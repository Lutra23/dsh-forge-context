/**
 * CC04: the `forge_context` tool surface (§7.1) — status, candidates, compact,
 * search, read, pin/unpin.
 *
 * This module is the orchestration layer; every dangerous step is delegated to
 * a module that owns it and has already been probed:
 *
 *   * span admission, idempotence and the official transaction → CC01
 *     (`admission.ts`, `transaction.ts`),
 *   * snapshots, protection and stage classification → CC02,
 *   * search and paging → CC03 (`history/*`).
 *
 * What CC04 owns is the JOIN: turning a session into candidates a model can
 * choose from, and turning a chosen candidate plus an agent-written summary
 * into a reviewed, priced, committed receipt.
 *
 * ── Snapshot identity ────────────────────────────────────────────────────────
 *
 * §6.1 warns that demanding a globally unchanged tail "导致工具永远无法压缩":
 * between `candidates` and `compact` the CURRENT turn necessarily appends the
 * tool-call/result pair and the assistant's summary prose. So the snapshot id
 * hashes only what must NOT drift within a turn — sessionId,
 * replaceGeneration, the user-admission seq, the Forge focus/binding
 * revisions — and the two quantities that DO drift within a turn (surface
 * hash, tail seq) are covered instead by admission's item-by-item slice check
 * and the protection re-check. A new user input, a task revision or a surface
 * replacement still changes the id; ordinary turn traffic does not.
 *
 * ── The NO_GAIN memory ───────────────────────────────────────────────────────
 *
 * A15's "反复无收益压缩 → 无循环" is not enforced by refusing to answer: the
 * tool answers NO_GAIN once per source version, then answers it from memory
 * without re-pricing. The key is the span's content hash, so a genuinely
 * changed span is re-evaluated, while a replay of the same numbers is a
 * constant-time refusal. Memory is per-session and in-process; it is a
 * circuit breaker, not a ledger — the log remains the only record.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { Session } from '@deepseek-ai/dsh-session';
import { readContextSnapshot } from './state/snapshot.js';
import type { ContextSnapshot, Field } from './state/snapshot.js';
import { describeField, unavailable } from './state/snapshot.js';
import { computeProtection, spansProtected, staleAgainstUserInput } from './state/protection.js';
import type { ProtectionReason } from './state/protection.js';
import { buildStageIndex } from './state/stage.js';
import type { StageClass } from './state/stage.js';
import { forgeExtension } from './state/snapshot.js';
import { buildBlockIndex } from './history/blocks.js';
import type { BlockIndex, SourceRef } from './history/blocks.js';
import { approxTokens } from './history/read.js';
import { USER_MESSAGE_LIST_CHARS, USER_MESSAGE_SPAN_CHARS, USER_MESSAGE_SPAN_FLOOR_CHARS, readSpanUserMessages } from './history/users.js';
import type { UserMessage } from './history/users.js';
import { admitCandidate, admitVerdict, firstShadowableIndex } from './compaction/admission.js';
import type { CandidateSpan } from './compaction/admission.js';
import { commitCompaction } from './compaction/transaction.js';
import type { CompressionReceipt, TransactionDeps } from './compaction/transaction.js';
import { ForgeContextError } from './compaction/errors.js';
import { readLedger } from './compaction/idempotence.js';
import { buildMechanicalDraft, MECHANICAL_DRAFT_PROVIDER, mechanicalDraftEligible } from './compaction/mechanical-draft.js';
import { reachedTargetHigh, workBudget } from './pressure.js';
import { verifyEvidenceRefs } from './evidence.js';
import {
  describeGainShortfall,
  diskPath,
  estimateGain,
  extractHardTokenEntries,
  filterSuperseded,
  filterSupersededOpenIssues,
  reviewSummary,
  serializeSummary,
  spanHash,
  summaryBlockId,
  throwIfRefused,
} from './summary.js';
import type { GainEstimate, HardTokenLabel, SummaryBlock, SummaryDraft, SummaryTaskRef } from './summary.js';

export const DEFAULT_CANDIDATE_LIMIT = 8;
export const MAX_CANDIDATE_LIMIT = 20;
export const MAX_COMPACT_BATCH = 8;

/** How much of a span's estimate the summary may spend before the gate closes. */
export const SUMMARY_BUDGET_RATIO = 0.6;
const issued = new WeakMap<Session, Map<string, SpanCandidate>>();
export function issuedCandidate(session: Session, candidateId: string): SpanCandidate {
  const candidate = issued.get(session)?.get(candidateId);
  // WP1: 这里原先是「span 身份必须与本轮一致」——一条新用户消息就会让刚签发的
  // 候选作废，模型于是重新签发、重新读数，一次整理里被这条挡了九次。候选真正
  // 能不能用，由 admitCandidate 逐 seq 判定：seq 全在面且未被遮蔽即可用。
  if (!candidate) throw new ForgeContextError('STALE_SNAPSHOT', '候选不在当前缓存中，请重新运行 candidates', {nextAction:'refresh-candidates'});
  return candidate;
}
const canonical = (v: unknown): unknown => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, value]) => [k, canonical(value)])) : v;
const inputHashOf = (p: CompactParams): string => {
  // `resolveCompactParams` materializes `autoDraft:false`, while an original
  // tool call may omit the optional field. Both are the same request and must
  // replay against the same ledger entry; keep `true` only when it is real.
  const normalized = {...p, autoDraft: p.autoDraft === true ? true : undefined};
  return createHash('sha256').update(JSON.stringify(canonical(normalized))).digest('hex');
};

// ── snapshot identity ────────────────────────────────────────────────────────

/**
 * Hash of the within-a-turn-stable facts. See the module note: this is what a
 * model echoes back, so it must neither change on ordinary turn traffic nor
 * stay silent on a real boundary change.
 */
export function computeSnapshotId(snapshot: ContextSnapshot): string {
  const focusRevision = snapshot.forge.state === 'known' ? snapshot.forge.value.focusRevision : -1;
  const bindingRevision = snapshot.forge.state === 'known' ? snapshot.forge.value.bindingRevision : -1;
  const userAdmission = snapshot.userAdmissionSeq.state === 'known' ? snapshot.userAdmissionSeq.value : -1;
  const material = [
    snapshot.sessionId,
    snapshot.replaceGeneration,
    userAdmission,
    focusRevision,
    bindingRevision,
    JSON.stringify(canonical(snapshot.todos)),
  ].join('|');
  return `snap:${createHash('sha256').update(material, 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * C5: the identity that decides whether a CANDIDATE is still the span it was.
 *
 * {@link computeSnapshotId} answers "is the session in the same state" and
 * deliberately folds in Forge focus/binding revisions and the todo mirror —
 * correct for reporting, fatal for candidate liveness. Measured on 2026-10-08:
 * seq 3311's compact died with "the snapshot this candidate came from is no
 * longer current", and the agent's own next line reads "my own TaskAction start
 * advanced seq". Advancing a task is the normal work the span is ABOUT; it must
 * not invalidate the span.
 *
 * So candidate liveness is keyed on what actually invalidates the SPAN:
 *   * a new real user input (the user changed what is being asked).
 *
 * That is the whole list. Task progress is not in it, and neither is
 * `replaceGeneration`: that counter is session-wide, so it bumps when ANY
 * candidate commits and would keep invalidating unrelated, non-overlapping
 * spans. Whether this span's nodes are still the nodes is answered far more
 * precisely by admission's item-by-item slice check at commit time.
 */
export function computeSpanId(snapshot: ContextSnapshot): string {
  const userAdmission = snapshot.userAdmissionSeq.state === 'known' ? snapshot.userAdmissionSeq.value : -1;
  return `span:${createHash('sha256').update(`${snapshot.sessionId}|${userAdmission}`, 'utf8').digest('hex').slice(0, 16)}`;
}

function candidateIdOf(snapshotId: string, seqs: readonly number[]): string {
  return `cand:${createHash('sha256').update(`${snapshotId}:${seqs.join(',')}`, 'utf8').digest('hex').slice(0, 12)}`;
}

// ── candidates ───────────────────────────────────────────────────────────────

export type CandidateClassification =
  /** Has unfinished task content; protection still excludes live exchanges and tail. */
  | 'ongoing-stage'
  /** §4.1 已结束阶段: tied to at least one done task. */
  | 'closed-stage'
  /** §4.1 halted: summarisable, but status and open items must survive. */
  | 'halted-stage'
  /** §4.1 可重新获取的旧输出: no task tie; recoverable via search/read. */
  | 'stale-output';

export interface SpanStageRef {
  readonly taskId: number;
  readonly label: string;
  readonly status: string;
  readonly stage: StageClass;
}

export interface SpanCandidate {
  readonly candidateId: string;
  readonly snapshotId: string;
  /** Exact ordered surface seqs; what `compact` must echo back verbatim. */
  readonly sourceSeqs: readonly number[];
  /** Content hash of the span's blocks; the NO_GAIN memory key. */
  readonly sourceHash: string;
  readonly stageRefs: readonly SpanStageRef[];
  readonly classification: CandidateClassification;
  /** Why the run stops where it stops — the protected neighbours, reported. */
  readonly protectionReasons: readonly ProtectionReason[];
  readonly estimatedTokens: number;
  /**
   * WP2: how much of `estimatedTokens` sits in tool-result blocks.
   *
   * Same measurement as `estimatedTokens` (approxTokens over readable prose),
   * never the host's route pricing — the two are separate accounts and mixing
   * them is what the gain note explicitly forbids. Pruning can drop these
   * without any summary, so a NO_GAIN whose span is mostly tool output has a
   * cheaper next move than "find a narrower range".
   */
  readonly prunableTokens: number;
  readonly spanChars: number;
  /** Token budget the summary should fit in for the gate to pass. */
  readonly summaryBudgetTokens: number;
  /**
   * C7: sourceSeqs that carry no readable prose (tool-call-only assistant
   * messages and other structure-only nodes).
   *
   * The candidate lists SURFACE nodes while `read` resolves BLOCK index
   * entries, and the two sets are not equal — measured on 2026-10-08, seq 3483
   * (an assistant/message whose only block is a tool-call) was listed by a
   * candidate and answered `no block matches "3483"` on read. Declaring the gap
   * here means an agent never has to discover it by failing.
   */
  readonly structureOnlySeqs: readonly number[];

  /**
   * The span's real user messages, in log order, with bounded openings.
   *
   * Measured 2026-10-11: writing one summary cost an archaeology round trip
   * first — page `blocks`, read the survivors, then guess which seqs the gate
   * would demand. The log already knew; this is that answer, so the summary can
   * be written from this call alone. `text` is an opening, not a copy:
   * `truncatedUserSeqs` names the ones to `read {seq}` for.
   */
  readonly userMessages: readonly UserMessage[];
  /** The gate-facing subset: seqs that MUST appear as origin=user. */
  readonly substantiveUserSeqs: readonly number[];
  /** Seqs whose embedded text was shortened; full text via `read {seq}`. */
  readonly truncatedUserSeqs: readonly number[];

  /**
   * WP2: whether `compact` would pass the pairing guard right now.
   *
   * advisory-only — the提交 path still re-checks, because the surface can move
   * between listing and submitting. Its value is elsewhere: a candidate whose
   * `submittable` is false costs nothing to skip, while discovering the same
   * fact at submit time costs a written summary that is then thrown away.
   *
   * Measured 2026-10-19: two batches in a row were refused `balancedAfter=false`
   * only after the summaries were authored.
   */
  readonly submittable: boolean;
  /**
   * WP2: why this candidate cannot be submitted, phrased as the defect a human
   * would name — `split-tool-pair` when the cut lands between a call and its
   * result, `unpairable` when the span holds an orphan result. Empty when
   * `submittable` is true.
   */
  readonly blockedBy: readonly string[];
  /** #13: pure stale output — compact {autoDraft:true} may skip the summary. */
  readonly autoDraftEligible: boolean;
  /**
   * WP6: 本候选含会话首条真实用户消息。
   *
   * 置位时提交必须带 `pinned`（逐字原文），否则那句「一开始我说的」就只剩
   * 摘要里的一句转述——而后续所有「这个」「刚才说的」都指着它。
   */
  readonly containsFirstUserMessage: boolean;

  /**
   * WP14/T2: 本候选包含上一次压缩的摘要替代节点
   * （`source.kind === 'compact-checkpoint'`）。
   *
   * 这不是普通 T1 增量折叠，而是“摘要的摘要”蒸馏候选：摘要只保留
   * decisions/outcomes/Open objectives，丢弃过程、寒暄与死胡同。
   */
  readonly containsPriorSummary: boolean;
  /** 为 true 时按 T2 蒸馏模板写摘要；与 containsPriorSummary 同源。 */
  readonly distillRecommended: boolean;
}

export interface CandidateList {
  /** Session-state identity: focus/binding revisions and todos included. */
  readonly snapshotId: string;
  /**
   * C5 candidate-liveness identity: user admission only.
   *
   * Submit against THIS. A candidate stays valid while the user asks the same
   * thing, even as the agent advances Forge tasks inside the span.
   */
  readonly spanId: string;
  readonly logTailSeq: number;
  readonly surfaceHash: string;
  readonly replaceGeneration: number;
  readonly candidates: readonly SpanCandidate[];
  /** R3-4: what keeps/kills the span identity, stated at issue time. */
  readonly spanPolicy: string;
  /** R3-6b: where the surface lands if every listed candidate commits. */
  readonly projection: { metric: string; netSavingIfAllCommitted: number; estimatedVisibleAfter: number; note: string };
  readonly referencePolicy: string;
  readonly candidatePolicy: string;
  /**
   * WP14: 最近一次已提交折叠的锚点。
   *
   * `endSeq` 之后的可见正文才是下一次增量折叠的候选范围；`growthTokens`
   * 是同一口径的当前增量。它不替代 `inventory`，只是把“上次折到哪”从
   * summarize 的记忆里搬到可核对的数据里。
   */
  readonly lastFold?: {
    readonly endSeq: number | null;
    readonly blockId: string | null;
    readonly growthTokens: number;
    readonly thresholdTokens: number;
  };
  /**
   * T2 蒸馏策略：仅当本批存在 `containsPriorSummary` 候选时返回。
   *
   * 普通折叠是 T1（消息→摘要）；包含旧摘要替代节点的候选是 T2（摘要→更短
   * 的摘要）。用同一条 T1 提示重写只会把旧摘要复述得更长，必须换模板。
   */
  readonly distillationPolicy?: string;
  /** C1: when origin=user is demanded, and where the real user seqs are. */
  readonly userOriginPolicy: string;
  /** C7: what structureOnlySeqs means and how to treat them. */
  readonly structureOnlyNote: string;
  readonly inventory: {
    metric: 'plugin-text-estimate'; visibleTokens: number; protectedTokens: number;
    compressibleTokens: number; totalCandidates: number;
    protectedByReason: readonly {reason: ProtectionReason; tokens: number}[];
    note: string;
  };
}

export interface CandidateOptions {
  readonly pinnedSeqs?: readonly number[];
  readonly limit?: number;
}

/**
 * Task refs a span is tied to, from the host's own records (A14 completion).
 *
 * The boundary carrier (`todo/write` + `forgeEvent`) is a LOG event, not a
 * surface node — measured in CC02's fixture, which appends it without
 * `surfaceOp`. So a span is tied to a task when the task's boundary falls
 * BETWEEN the span's first and last seq, not when it is one of the span's
 * nodes: the stage switch happened inside the range the summary covers.
 */
function stageRefsOf(session: Session, stage: ReturnType<typeof buildStageIndex>, seqs: readonly number[]): SpanStageRef[] {
  if (seqs.length === 0) return [];
  const first = seqs[0] as number;
  const last = seqs[seqs.length - 1] as number;
  const seen = new Map<number, SpanStageRef>();
  const boundaries = session.snapshotEvents().filter(event => event.seq <= last && forgeExtension(event)?.type === 'forge/task-boundary');
  const previousBoundary = boundaries.findLast(event => event.seq < first);
  for (const event of boundaries) {
    if (event.seq < first && event !== previousBoundary) continue;
    const ext = forgeExtension(event);
    if (ext === null || ext.type !== 'forge/task-boundary') continue;
    const data = ext.data;
    if (typeof data !== 'object' || data === null) continue;
    const taskId = (data as { taskId?: unknown }).taskId;
    if (typeof taskId !== 'number') continue;
    if (seen.has(taskId)) continue;
    const item = stage.items.find((candidate) => candidate.id === taskId);
    if (item === undefined) continue;
    seen.set(taskId, {
      taskId,
      label: item.label,
      status: item.status,
      stage: item.stage,
    });
  }
  return [...seen.values()];
}

/**
 * List the contiguous unprotected runs the agent may propose.
 *
 * A run never includes a protected node, so the system head, the user
 * admission, live instructions, the Memo snapshot, the recent tail and pins
 * are structurally absent rather than filtered out afterwards — the run ends
 * where protection begins, and {@link SpanCandidate.protectionReasons} says
 * why, which is §7.1's "保护原因" made answerable.
 */
/**
 * WP2/WP12: would `compact` accept this exact span right now?
 *
 * Calls the SAME `admitVerdict` the submit path calls, and does nothing else
 * except name the refusal for the listing. That is the whole point: this used
 * to run the pairing guards alone, so a candidate that was not a contiguous
 * surface slice was announced `submittable: true` and then refused
 * `INVALID_SPAN` on submit (2026-10-19: three `structureOnlySeqs` candidates,
 * an 8/8 batch rejected after the summaries were authored).
 *
 * Advisory only in the sense that the surface can move between listing and
 * submitting — `admitCandidate` still re-judges. It is no longer advisory in
 * the sense of using different criteria: there is one judge.
 */
function pairingPrecheck(session: Session, seqs: readonly number[]): Pick<SpanCandidate, 'submittable' | 'blockedBy'> {
  const first = seqs[0];
  if (first === undefined) return {submittable: false, blockedBy: ['empty-span']};
  const verdict = admitVerdict(session, {candidateId: '', snapshotId: '', sourceSeqs: seqs});
  return verdict.ok
    ? {submittable: true, blockedBy: []}
    : {submittable: false, blockedBy: [verdict.reason]};
}

/**
 * WP7: 把 seq 列表折成连续闭区间，按起点升序。
 *
 * sourceSeqs 常常不连续（钉住的消息、被遮蔽的节点都会造成空洞），逐 seq 列出
 * 会让「如何找回」那行变成一串噪音。折成区间后既准确又可读：读区间起点就能
 * 从那段历史开头翻起。
 */
function toClosedRanges(seqs: readonly number[]): readonly (readonly [number, number])[] {
  const ordered = [...new Set(seqs.filter(seq => Number.isInteger(seq)))].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const seq of ordered) {
    const tail = ranges[ranges.length - 1];
    if (tail !== undefined && seq === tail[1] + 1) tail[1] = seq;
    else ranges.push([seq, seq]);
  }
  return ranges;
}

/**
 * WP9: 把相邻的同主题候选合并成一个单区间。
 *
 * 三次事务换一次事务，省的是真实成本：每次 compaction 都重写一段历史，而
 * prefix cache 在重写点之后全部失效（E5）。12 次事务里有一大半本可以合并。
 *
 * 三条硬边界，越过任何一条就不合并：
 * 1. 必须相邻——中间隔着别的未保护段就不算「连续历史」，合并会制造一个谎称
 *    连续的区间。
 * 2. classification 必须相同，且 stageRefs 的任务集必须一致。跨主题合并会把
 *    「两件事」写成「一件事的摘要」，读者再也没法按主题找回。
 * 3. 合并后的切点必须重新通过配对校验。原来两个候选各自平衡，不代表拼起来的
 *    端点也平衡——这是新位置，得重新量。
 */
function mergeAdjacentCandidates(
  session: Session,
  nodes: readonly number[],
  protection: { readonly seqs: ReadonlySet<number> },
  candidates: readonly SpanCandidate[],
): SpanCandidate[] {
  // 2026-10-19 ROLLBACK (task #25): this merger is disabled on purpose.
  //
  // Merging two runs that are separated by exactly one protected node produced a
  // `sourceSeqs` list with a hole where the protected node sat. Admission demands
  // a contiguous slice of the surface, so the merged candidate was refused with
  // INVALID_SPAN; folding the protected node into the span instead trips
  // PROTECTED_RANGE. There is no legal single-interval span across a protected
  // node (measured 2026-10-19 against 0.0.3's kernel finding that compactRegion
  // takes one contiguous region), so a merged candidate was un-submittable by
  // construction while still crowding the listing and hiding the two real runs
  // behind it. Keep the listing split; the transaction-count win is not worth
  // publishing candidates that can never commit.
  return [...candidates];
}

export function listCandidates(session: Session, options: CandidateOptions = {}): CandidateList {
  const snapshot = readContextSnapshot(session);
  const snapshotId = computeSnapshotId(snapshot);
  const spanId = computeSpanId(snapshot);
  const protection = computeProtection(session, snapshot, options.pinnedSeqs === undefined ? {} : { pinnedSeqs: options.pinnedSeqs });
  const stage = buildStageIndex(snapshot);
  const index = buildBlockIndex(session);
  const nodes = [...session.surface.nodes];
  const firstAllowed = firstShadowableIndex(session);
  const newest = newestSummaryBlock(session);
  const lastFoldEndSeq = newest === null ? null : shadowedEndOf(newest.block);
  // WP6: 会话里第一条真实用户消息。它在哪儿，决定了哪个候选必须带 pinned。
  const firstUserSeq = nodes.find((seq) => {
    const event = session.eventAt(seq) as { type?: string; source?: { kind?: string } } | undefined;
    return event?.type === 'user/message' && event.source?.kind === 'user';
  });

  const runs: number[][] = [];
  let current: number[] = [];
  for (let i = firstAllowed; i < nodes.length; i += 1) {
    const seq = nodes[i] as number;
    if (protection.seqs.has(seq)) {
      if (current.length > 0) runs.push(current);
      current = [];
    } else {
      current.push(seq);
    }
  }
  if (current.length > 0) runs.push(current);

  const reasonMap = new Map(protection.entries.map((entry) => [entry.seq, entry.reasons]));
  const neighboursOf = (run: readonly number[]): ProtectionReason[] => {
    const start = nodes.indexOf(run[0] as number);
    const end = start + run.length;
    const out: ProtectionReason[] = [];
    for (const at of [start - 1, end]) {
      const seq = nodes[at];
      if (seq === undefined) continue;
      for (const reason of reasonMap.get(seq) ?? []) out.push(reason);
    }
    return [...new Set(out)].sort();
  };

  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_CANDIDATE_LIMIT), MAX_CANDIDATE_LIMIT);
  // The embedded user text is ONE budget for the whole listing, split evenly and
  // floored: eight large candidates must not turn a single `candidates` call into
  // a novel the caller pays for on every compaction.
  const spanUserChars = Math.max(USER_MESSAGE_SPAN_FLOOR_CHARS,
    Math.min(USER_MESSAGE_SPAN_CHARS, Math.floor(USER_MESSAGE_LIST_CHARS / Math.max(1, Math.min(runs.length, limit)))));
  const allCandidates = runs
    .map((run): SpanCandidate | null => {
      const blocks = run
        .map((seq) => index.bySeq.get(seq) ?? null)
        .filter((block): block is NonNullable<typeof block> => block !== null);
      const estimatedTokens = blocks.reduce((sum, block) => sum + approxTokens(block.text), 0);
      const prunableTokens = blocks.reduce((sum, block) => block.kind === 'tool-result' ? sum + approxTokens(block.text) : sum, 0);
      const stageRefs = stageRefsOf(session, stage, run);
      // R4: enumeration, not a better search. The span's real user messages come
      // with the candidate, so writing a summary no longer starts with a paging
      // expedition. Budgeted, because they ride in the same answer as everything
      // else the caller pays for.
      const userSpan = readSpanUserMessages(session, run, {index, maxChars: spanUserChars});
      const classification: CandidateClassification =
        stageRefs.some((ref) => ref.stage === 'current' || ref.stage === 'upcoming') ? 'ongoing-stage'
        : stageRefs.some((ref) => ref.stage === 'halted') ? 'halted-stage'
        : stageRefs.some((ref) => ref.stage === 'finished') ? 'closed-stage'
        : 'stale-output';
      const containsPriorSummary = run.some((seq) => isCompactCheckpoint(session, seq));
      return {
        candidateId: candidateIdOf(spanId, run),
        snapshotId: spanId,
        sourceSeqs: [...run],
        sourceHash: spanHash(run.map((seq) => String(seq)).concat(blocks.map((block) => block.text))),
        stageRefs,
        classification,
        protectionReasons: neighboursOf(run),
        estimatedTokens,
        prunableTokens,
        spanChars: blocks.reduce((sum, block) => sum + block.chars, 0),
        summaryBudgetTokens: Math.max(64, Math.min(8192, Math.floor(estimatedTokens * SUMMARY_BUDGET_RATIO))),
        structureOnlySeqs: run.filter((seq) => !index.bySeq.has(seq)),
        userMessages: userSpan.messages,
        substantiveUserSeqs: userSpan.substantiveSeqs,
        truncatedUserSeqs: userSpan.truncatedSeqs,
        ...pairingPrecheck(session, run),
        autoDraftEligible: mechanicalDraftEligible(userSpan.substantiveSeqs, stageRefs.length),
        containsFirstUserMessage: firstUserSeq !== undefined && run.includes(firstUserSeq),
        containsPriorSummary,
        distillRecommended: containsPriorSummary,
      };
    })
    .filter((candidate): candidate is SpanCandidate => candidate !== null);
  // WP9: 相邻且同主题的候选合并成一个单区间。
  //
  // 动机是 E5：每多一次事务，就多改一次历史，prefix cache 就多失效一次。12 次
  // 合成 3–4 次，省下的是真实的重写成本。
  //
  // 但合并会稀释摘要——不同主题挤进一份记录，读者更难定位。所以只在两候选
  // classification 相同、且 stageRefs 指向同一批任务时才合；跨阶段一律不合。
  // 合并后重跑配对校验：新切点可能正好落在某个未配对的工具调用上。
  const mergedAll = mergeAdjacentCandidates(session, nodes, protection, allCandidates);
  // Ranking weights the reclaimable tool-result share on top of raw size: two
  // spans of equal size are not equally worth compressing. A span that is mostly
  // tool output loses almost nothing when summarised (and the host pruner would
  // eat much of it anyway), while a span of dense prose loses real content. The
  // prunable share is added at half weight so it reorders near-ties without
  // letting a small-but-tool-heavy span outrank a genuinely large one.
  const rank = (c: { readonly estimatedTokens: number; readonly prunableTokens: number }): number =>
    c.estimatedTokens + c.prunableTokens / 2;
  // 0.0.8：同分尾部偏好（tail-first tie-break）。压缩替换靠后的段只断其后前缀，
  // 替换靠前的段断其后全部——同收益下先压尾部，KV 前缀从头部保住更多；达标即停时
  // 也更不容易留下"头部老前缀已断、尾部低密度段未压"的最差组合（外部审计二轮）。
  // 只影响 near-ties，不打翻体积主序。
  const tailSeq = (c: { readonly sourceSeqs: readonly number[] }): number =>
    c.sourceSeqs.length > 0 ? Math.max(...c.sourceSeqs) : 0;
  const allCandidatesSorted = mergedAll.sort((a, b) => rank(b) - rank(a) || tailSeq(b) - tailSeq(a));
  const candidates = allCandidatesSorted.slice(0, limit);
  const sizeOf = (seq: number) => approxTokens(index.bySeq.get(seq)?.text ?? '');
  const protectedByReason = new Map<ProtectionReason, number>();
  for (const entry of protection.entries) for (const reason of entry.reasons)
    protectedByReason.set(reason, (protectedByReason.get(reason) ?? 0) + sizeOf(entry.seq));

  const cache = issued.get(session) ?? new Map<string, SpanCandidate>();
  for (const candidate of candidates) cache.set(candidate.candidateId, candidate);
  while (cache.size > 128) cache.delete(cache.keys().next().value as string);
  issued.set(session, cache);
  const visibleTokens = nodes.reduce((n,s)=>n+sizeOf(s),0);
  return {
    snapshotId,
    spanId,
    logTailSeq: snapshot.logTailSeq,
    surfaceHash: snapshot.surfaceHash,
    replaceGeneration: snapshot.replaceGeneration,
    candidates,
    // R3-4: the freshness rule was a convention you learned by tripping it
    // (a read between candidates and preview is fine; a new user message is
    // not, and nothing told you which). Make it discoverable at issue time.
    spanPolicy: `候选随 spanId（${spanId}）存活：仅新真实用户消息（userAdmissionSeq 变化）或换会话时失效；read/search/blocks/evidence/pin/preview/candidates 与工程操作都不失效。跨度越大越易被中途的新用户消息作废；提交报 STALE_SNAPSHOT 会附 current spanId。`,
    // R3-6b: where the surface lands if everything listed is committed — the
    // caller plans the batch instead of measuring after the fact.
    projection: { metric:'plugin-text-estimate',
      netSavingIfAllCommitted: candidates.reduce((n,c)=>n+Math.max(0,c.estimatedTokens-c.summaryBudgetTokens),0),
      estimatedVisibleAfter: Math.max(0, visibleTokens-candidates.reduce((n,c)=>n+Math.max(0,c.estimatedTokens-c.summaryBudgetTokens),0)),
      note:'按 candidates 全部提交、每份摘要顶满 summaryBudgetTokens 的保守估算；实际摘要更短则更多回收。正文口径，不含请求封装。' },
    inventory: { metric:'plugin-text-estimate', visibleTokens,
      protectedTokens:nodes.filter(s=>protection.seqs.has(s)).reduce((n,s)=>n+sizeOf(s),0),
      compressibleTokens:allCandidates.reduce((n,c)=>n+c.estimatedTokens,0),totalCandidates:allCandidates.length,
      protectedByReason:[...protectedByReason].map(([reason,tokens])=>({reason,tokens})),
      note:'正文估算，不含工具定义、请求封装与媒体价格；保护原因可能重叠，不可相加。保护正文是当前可见正文的下限，不是宿主请求的精确最低值。' },
    referencePolicy: 'requirements[].sourceRefs 只填已核对的正文 seq（本候选 sourceSeqs 的精确成员或上级摘要来源）：不能按区间补齐，不能填 step/start、任务 ID 或工具调用 ID；无法定位可省略，但约束正文与来源类别必留。',
    candidatePolicy: '按预计体积降序。优先 compact_batch（≤8 项、互不重叠），逐段复测做到达标即停；已在上下文的原文不必重读。旧候选在本进程 128 个缓存内。summaryBudgetTokens ≤8192 仅为建议，不能据此删必留约束。lastFold.endSeq 是最近一次已提交折叠的终点；普通增量折叠只锚定其后的可见正文，lastFold.growthTokens 为同口径当前增量。',
    lastFold: {
      endSeq: lastFoldEndSeq,
      blockId: newest === null ? null : (newest.block.blockId || summaryBlockId(newest.seq)),
      growthTokens: growthTokensSince(session, index.blocks, lastFoldEndSeq),
      thresholdTokens: GROWTH_GATE_TOKENS,
    },
    ...(candidates.some((candidate) => candidate.containsPriorSummary)
      ? { distillationPolicy: '本批存在 T2 蒸馏候选（containsPriorSummary=true）：它包含上一次压缩的摘要替代节点。摘要只保留 decisions/outcomes/Open objectives 与用户约束，丢弃过程、寒暄、重复读取和死胡同；不要把旧摘要原样复述成更长版本。' }
      : {}),
    // 2026-10-20 实测：candidates 是最常调用的动作，这五段静态说明每次原样重吐约 1.1KB。
    // 只在该规则真能改变本批决策时才返回全文，其余情况留空串（字段名与类型不变）。
    userOriginPolicy: allCandidates.some(c => c.substantiveUserSeqs.length > 0)
      ? 'origin=user 仅当候选含真实可保留的用户消息（source.kind===\'user\'）。candidates[].userMessages 已列出区间内全部真实用户消息（truncated 用 read {seq} 取全文），无需再翻 blocks/search；其 substantiveUserSeqs 须写成 origin=user。纯提示句（"." / "继续"）时 userOriginRequired=false：不得编造用户要求，也不得把插件注入快照借 user 身份保留（宿主会核 sourceRefs）。无可靠定位则省略 sourceRefs。'
      : '',
    structureOnlyNote: allCandidates.some(c => c.structureOnlySeqs.length > 0)
      ? 'structureOnlySeqs 只含 tool-call 等结构块、无正文可读，参与遮蔽但不参与读取；sourceSeqs 提交时须原样回抄。'
      : '',
  };
}

// ── status ───────────────────────────────────────────────────────────────────

/** §8's pressure reading, supplied by the host adapter when it exists. */
export interface PressureReading {
  readonly routeKey?: string | null;
  readonly source: string;
  readonly windowTokens: number | null;
  readonly requestTokens: number | null;
  readonly measuredAt: string;
  /** window − outputReserve − safetyMargin, as actually applied. */
  readonly effectiveBudgetTokens?: number;
}

/**
 * One-line "what is still open" index, derived from the newest committed
 * summary block and the host-published Todo mirror.
 *
 * This is deliberately a READ projection: it adds no summary-schema field,
 * rewrites nothing, and never changes what gets compacted. It exists so a
 * long session can answer "what am I still supposed to do?" without
 * re-reading a long summary block.
 */
export interface OpenObjectives {
  /** `Open objectives: ...`; empty when nothing open is recorded. */
  readonly headline: string;
  readonly openIssues: readonly string[];
  readonly nextAction: string | null;
  readonly activeTodos: readonly { readonly text: string; readonly status: string; readonly taskId: number | null }[];
  /** `sb:<seq>` of the newest committed summary block, when one exists. */
  readonly sourceBlockId: string | null;
}

export interface StatusReport {
  readonly snapshotId: string;
  readonly logTailSeq: number;
  readonly replaceGeneration: number;
  readonly bound: boolean;
  readonly focus: string;
  readonly openObjectives: OpenObjectives;
  /** WP14: 上次折叠之后的增量正文估算与 bili 增长门读数。 */
  readonly growthSinceLastFold: GrowthSinceLastFold;
  readonly stageCounts: Readonly<Record<StageClass, number>>;
  readonly collapsibleTaskIds: readonly number[];
  readonly haltedTaskIds: readonly number[];
  readonly protectionCounts: readonly { readonly reason: ProtectionReason; readonly count: number }[];
  readonly pinned: readonly { readonly seq: number; readonly purpose: string }[];
  readonly pressure: Field<PressureReading>;
  /** WP3: 用五个字段回答「下一步做什么」，省得调用方从 reason 文案里猜。 */
  readonly next: NextMove;
}

/** WP3: the five answers a caller needs to act without re-reading prose reasons. */
export interface NextMove {
  /** compact-now: 已到停止线；compact: 闸门已关必须整理；continue: 正常干活；unknown: 没有压力读数；escape: 闸门已关但无安全候选，必须走逃生通道。 */
  readonly action: 'compact-now' | 'compact' | 'continue' | 'unknown' | 'escape';
  /**
   * WP13: 距「及格线」targetHigh 还需回收多少 token；已达标为 0。
   *
   * 原先按 targetLow 计算，于是 150K 已达标时它仍报「还差 50K」——把及格线误读
   * 成「越低越好」，实测导致已经达标之后还在连续压缩（201,752 时满足条件却继续
   * 压，越压越乱）。到线即停是明确要求：能再压才再压，而不是必须再压。
   */
  readonly needTokens: number;
  /**
   * WP13: 若还想主动下探，到 targetLow 的剩余量；0 表示已在下限或以下。
   *
   * 纯参考值：它不出现在任何 hint 的行动号召里，也不参与停止判据。存在的唯一
   * 理由是「想知道还能省多少」时不必自己算。
   */
  readonly optionalDeepTokens: number;
  /** 建议优先压的未保护区间（seq 闭区间），按跨度降序，最多 3 段。 */
  readonly targets: readonly (readonly [number, number])[];
  /** 维护闸门是否已落下（落下时只放行只读检索，挡住写入与 shell）。 */
  readonly gate: 'open' | 'closed';
  /** 一句人话：下一步做什么、为什么。 */
  readonly hint: string;
  /**
   * WP5: 闸门已关却无安全候选时，可以走的三条出口。
   *
   * 非空即表示「正常整理这条路已经堵死」——此时继续读 reason 或反复重试同一候选
   * 都不会有结果；必须从这三条里选一条，否则会话就停在植物人态。
   */
  readonly escapes: readonly NextMoveEscape[];
}

/** WP5: 一条可执行的逃离闸门的路径。 */
export interface NextMoveEscape {
  /** 动作名，直接对应一个可调用的入口。 */
  readonly action: 'pin-and-skip' | 'force-unlock' | 'panel-tidy';
  /** 这条路径能解决什么、代价是什么（一句人话）。 */
  readonly hint: string;
  /** 是否需要人（主人）在面板上确认。 */
  readonly requiresHuman: boolean;
}

export interface StatusOptions {
  readonly pinnedSeqs?: readonly number[];
  readonly pinPurposes?: ReadonlyMap<number, string>;
  readonly pressure?: () => Field<PressureReading>;
  /**
   * WP5: 已算好的「可安全提交候选数」。
   *
   * 由知道候选清单的调用方传入（panel-service 本来就要算一份 budgetAnalysis，
   * 直接复用）。省略时传 null 给 nextMove —— 那是「不知道」，不是「零个」，
   * 所以不会误报 escape。
   */
  readonly safeCandidateCount?: number;
  /**
   * WP11: how many of the suggested target spans' tokens are tool results.
   *
   * Tool output is the cheapest thing to compress: the host pruner would eat it
   * on overflow anyway, so summarising it loses almost nothing. Surfacing the
   * number lets the caller pick the span that costs least to lose. Omitted when
   * the caller has no candidate list — absent means "unknown", not "zero".
   */
  readonly prunableInTargets?: number;
}

const CLOSED_TODO_STATUSES = new Set(['done', 'completed', 'cancelled', 'skipped']);

/** Newest committed summary block, recovered from the durable ledger. */
function newestSummaryBlock(session: Session): { readonly block: SummaryBlock; readonly seq: number } | null {
  let best: { readonly block: SummaryBlock; readonly seq: number } | null = null;
  for (const entries of readLedger(session.snapshotEvents()).values()) {
    for (const entry of entries) {
      const candidate = entry.metadata?.['summaryBlock'];
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
      if (best === null || entry.summarySeq > best.seq) {
        best = { block: candidate as unknown as SummaryBlock, seq: entry.summarySeq };
      }
    }
  }
  return best;
}

/**
 * Derive the compact "Open objectives" line from the newest summary block's
 * openIssues/nextAction plus the host Todo mirror. Read-only by construction:
 * it never writes a summary and never touches protection.
 */
function readOpenObjectives(session: Session, snapshot: ContextSnapshot): OpenObjectives {
  const newest = newestSummaryBlock(session);
  const openIssues = (newest?.block.openIssues ?? [])
    .filter((issue) => typeof issue === 'string' && issue.trim().length > 0)
    .slice(0, 8);
  const rawNext = newest?.block.nextAction;
  const nextAction = typeof rawNext === 'string' && rawNext.trim().length > 0 ? rawNext.trim() : null;
  const todos = snapshot.todos.state === 'known' ? snapshot.todos.value : [];
  const activeTodos = todos
    .filter((todo) => !CLOSED_TODO_STATUSES.has(todo.status))
    .slice(0, 8)
    .map((todo) => ({ text: todo.label, status: todo.status, taskId: todo.taskId ?? null }));
  const parts = [
    ...openIssues,
    ...(nextAction === null ? [] : [`下一步：${nextAction}`]),
    ...activeTodos.map((todo) => `[${todo.status}] ${todo.text}`),
  ];
  const body = parts.join(' ｜ ');
  return {
    headline: body.length === 0 ? '' : `Open objectives: ${body.length > 600 ? `${body.slice(0, 600)}…` : body}`,
    openIssues,
    nextAction,
    activeTodos,
    sourceBlockId: newest === null ? null : (newest.block.blockId || summaryBlockId(newest.seq)),
  };
}

/**
 * WP14: bili-style growth-gate reading.
 *
 * The measured quantity is "readable surface content after the newest fold's
 * shadowedRange.end", not `requestTokens - lastRequestTokens`: the host request
 * includes the system prompt and tool schema, which are not foldable growth,
 * and the plugin does not persist a request baseline. The host reading stays
 * authoritative for the pressure gate; this is the increment signal that tells
 * a caller whether a new fold has enough new material to be worth starting.
 */
export interface GrowthSinceLastFold {
  /** Sum of approxTokens over surface prose blocks strictly after the anchor. */
  readonly tokens: number;
  /** Bili's 50K growth floor; advisory, not a second auto-tidy trigger. */
  readonly thresholdTokens: number;
  /** True when `tokens >= thresholdTokens`; a growth gate, not a pressure gate. */
  readonly ready: boolean;
  /** Host requestTokens / windowTokens, when the pressure reading is known. */
  readonly windowRatio: number | null;
  /** Bili's 45% window reference; null when pressure is unknown. */
  readonly windowGateReady: boolean | null;
  /** Newest summary's largest shadowedRange.end; null when nothing folded yet. */
  readonly lastFoldEndSeq: number | null;
  readonly lastFoldBlockId: string | null;
  readonly note: string;
}

export const GROWTH_GATE_TOKENS = 50_000;
export const GROWTH_WINDOW_RATIO = 0.45;

function shadowedEndOf(block: SummaryBlock): number | null {
  let end: number | null = null;
  for (const range of block.shadowedRanges ?? []) {
    const candidate = Math.max(range[0], range[1]);
    if (end === null || candidate > end) end = candidate;
  }
  return end;
}

function isCompactCheckpoint(session: Session, seq: number): boolean {
  const event = session.eventAt(seq);
  if (event === undefined) return false;
  if (event.type === 'compaction/summary') return true;
  if (event.type !== 'user/message') return false;
  const data = event.data;
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false;
  const source = (data as Record<string, unknown>)['source'];
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return false;
  return (source as Record<string, unknown>)['kind'] === 'compact-checkpoint';
}

function growthTokensSince(
  session: Session,
  blocks: BlockIndex['blocks'],
  lastFoldEndSeq: number | null,
): number {
  let tokens = 0;
  for (const block of blocks) {
    if (!block.onSurface) continue;
    if (block.kind === 'system' || block.kind === 'developer' || block.kind === 'summary') continue;
    if (lastFoldEndSeq !== null && block.seq <= lastFoldEndSeq) continue;
    // The replacement message is the fold's own artifact, not new growth.
    if (isCompactCheckpoint(session, block.seq)) continue;
    tokens += approxTokens(block.text);
  }
  return tokens;
}

function readGrowthSinceLastFold(
  session: Session,
  newest: { readonly block: SummaryBlock; readonly seq: number } | null,
  pressure: PressureReading | null,
  blocks?: BlockIndex['blocks'],
): GrowthSinceLastFold {
  const lastFoldEndSeq = newest === null ? null : shadowedEndOf(newest.block);
  const tokens = growthTokensSince(session, blocks ?? buildBlockIndex(session).blocks, lastFoldEndSeq);
  const windowRatio = pressure !== null && pressure.requestTokens !== null && pressure.windowTokens !== null && pressure.windowTokens > 0
    ? pressure.requestTokens / pressure.windowTokens
    : null;
  return {
    tokens,
    thresholdTokens: GROWTH_GATE_TOKENS,
    ready: tokens >= GROWTH_GATE_TOKENS,
    windowRatio,
    windowGateReady: windowRatio === null ? null : windowRatio >= GROWTH_WINDOW_RATIO,
    lastFoldEndSeq,
    lastFoldBlockId: newest === null ? null : (newest.block.blockId || summaryBlockId(newest.seq)),
    note: '正文估算（approxTokens），只统计上次 shadowedRange.end 之后的可见内容；不含系统提示、工具定义与媒体。ready 只表示增量达到 50K；windowGateReady 是窗口占比 ≥45% 的参考门，实际是否整理仍以 next.action 为准。',
  };
}

/** §7.1 `forge_context status`: pressure, focus, protection, receipts — not history. */
export function statusReport(session: Session, options: StatusOptions = {}): StatusReport {
  const snapshot = readContextSnapshot(session);
  const protection = computeProtection(session, snapshot, options.pinnedSeqs === undefined ? {} : { pinnedSeqs: options.pinnedSeqs });
  const stage = buildStageIndex(snapshot);

  const counts: Record<StageClass, number> = { current: 0, finished: 0, upcoming: 0, halted: 0 };
  for (const item of stage.items) counts[item.stage] += 1;

  const reasonCounts = new Map<ProtectionReason, number>();
  for (const entry of protection.entries) {
    for (const reason of entry.reasons) reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }

  const pinned = [...(options.pinnedSeqs ?? [])].map((seq) => ({
    seq,
    purpose: options.pinPurposes?.get(seq) ?? '(pin purpose not recorded)',
  }));

  const pressure: Field<PressureReading> = options.pressure === undefined
    ? unavailable<PressureReading>('pressure metering is wired by the host adapter (CC06); this call reports without it')
    : options.pressure();

  return {
    snapshotId: computeSnapshotId(snapshot),
    logTailSeq: snapshot.logTailSeq,
    replaceGeneration: snapshot.replaceGeneration,
    bound: snapshot.bound,
    focus: describeField(snapshot.forge, (forge) =>
      forge.taskId === null ? `${forge.projectId} (project-bound, no task)` : `#${forge.taskId} ${forge.title}`),
    openObjectives: readOpenObjectives(session, snapshot),
    growthSinceLastFold: readGrowthSinceLastFold(
      session,
      newestSummaryBlock(session),
      pressure.state === 'known' ? pressure.value : null,
    ),
    stageCounts: counts,
    collapsibleTaskIds: stage.items.filter((item) => item.collapsible && item.id !== null).map((item) => item.id as number),
    haltedTaskIds: stage.halted.filter((item) => item.id !== null).map((item) => item.id as number),
    protectionCounts: [...reasonCounts.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count),
    pinned,
    pressure,
    next: nextMove(pressure, protection, session.surface.nodes, options.safeCandidateCount ?? null, options.prunableInTargets ?? null),
  };
}

/**
 * WP3: turn raw numbers into the five answers. Kept out of `statusReport` so the
 * rule reads as data in → data out, and so every caller gets the same answer
 * instead of re-deriving it from prose.
 */
function nextMove(
  pressure: Field<PressureReading>,
  protection: { readonly seqs: ReadonlySet<number> },
  nodes: readonly number[],
  safeCandidates: number | null,
  /** WP11: reclaimable tool-result tokens across the suggested targets, if known. */
  prunableInTargets: number | null = null,
): NextMove {
  const reading = pressure.state === 'known' ? pressure.value : null;
  const budget = reading === null ? null : workBudget(reading);
  if (budget === null) {
    return { action: 'unknown', needTokens: 0, optionalDeepTokens: 0, targets: [], gate: 'open', escapes: [],
      hint: '没有压力读数：先确认宿主适配器接上了 tokenMeter，再判断要不要整理。' };
  }
  const used = reading?.requestTokens ?? 0;
  const gate: 'open' | 'closed' = used >= budget.autoTidy ? 'closed' : 'open';
  // WP13: 达标即停。这两个数都只是读数，不是号召——
  // needTokens 以及格线（targetHigh）为分母，到线（含容差带）即 0，回答「还需不需要动手」；
  // optionalDeepTokens 以目标线（targetLow）为分母，只回答「还能再省多少」。
  // 「达标」只由 reachedTargetHigh 定义，与 auto-tidy 的完成判据同源。
  const reached = reachedTargetHigh(budget, used);
  const needTokens = reached ? 0 : used - budget.targetHigh;
  const optionalDeepTokens = Math.max(0, used - budget.targetLow);
  const targets = unprotectedSpans(nodes, protection.seqs);

  // WP5: 闸门关着，却没有任何能安全提交的候选。此时说「去整理」是死路——
  // 每次尝试都会被配对守卫拒掉，而拒绝不解闸门，会话就锁在这里。
  // 判据用「安全候选数」而非「候选数」：有候选但全不可提交，与没有候选等价。
  const stuck = gate === 'closed' && safeCandidates === 0;
  if (stuck) {
    return {
      action: 'escape',
      needTokens,
      optionalDeepTokens,
      targets,
      gate,
      hint: `闸门已关（${used} ≥ ${budget.autoTidy}），但没有可安全提交的候选：剩下的跨段都会切断工具调用与其结果。继续重试同一候选不会通过，必须从 escapes 里选一条。`,
      escapes: [
        { action: 'pin-and-skip', requiresHuman: false,
          hint: '把当前最需要保留的段落 pin 住，再对剩余区间重新取候选——保护会把坏切点挤出去。' },
        { action: 'force-unlock', requiresHuman: true,
          hint: '强制解除闸门并记一条审计（谁解的、为什么）。代价是超限风险自担，适合确认不会再爆的时候。' },
        { action: 'panel-tidy', requiresHuman: true,
          hint: '在面板里手动请求一次整理，走手动通道，不受自动闸门的候选限制。' },
      ],
    };
  }

  const action: NextMove['action'] = used >= budget.stop ? 'compact-now' : gate === 'closed' ? 'compact' : 'continue';
  const deep = optionalDeepTokens > 0 ? `；若想再省，最低可到 ${budget.targetLow}（还差 ${optionalDeepTokens}，可选，不追也行）` : '';
  const hint = action === 'continue'
    ? needTokens === 0
      ? `压力正常（${used} ≤ 及格线 ${budget.targetHigh}），已达标：不要再调 candidates/preview/compact，把注意力还给工程任务${deep}。`
      : `闸门开着，正常干活；距整理线还差 ${Math.max(0, budget.autoTidy - used)} tokens。`
    : needTokens === 0
      // 达标分支必须把「停」说清楚：旧文案在这里仍然报「回收 N 可到 targetLow」，
      // 于是刚达标就继续压，压完再压——实测就是这么把会话压乱的。
      ? `已达标（${used} ≤ ${budget.targetHigh}），到此为止：不要再调 candidates/preview/compact，回到工程任务${deep}。`
      : `闸门已关（${used} ≥ ${budget.autoTidy}）：再回收 ${needTokens} tokens 即达及格线 ${budget.targetHigh}；建议区间 ${targets.length ? targets.map(([a, b]) => `${a}→${b}`).join('、') : '无（全被保护）'}${prunableInTargets !== null && prunableInTargets > 0 ? `。其中约 ${prunableInTargets} tokens 是工具结果——先压它几乎不丢信息，宿主 pruner 本来也会裁掉` : ''}${deep}。`;
  return { action, needTokens, optionalDeepTokens, targets, gate, hint, escapes: [] };
}

/** Contiguous runs of surface nodes no protection reason covers, widest first. */
function unprotectedSpans(nodes: readonly number[], protectedSeqs: ReadonlySet<number>): readonly (readonly [number, number])[] {
  const spans: (readonly [number, number])[] = [];
  let start: number | null = null;
  let end = 0;
  for (const seq of nodes) {
    if (protectedSeqs.has(seq)) {
      if (start !== null) spans.push([start, end]);
      start = null;
    } else {
      if (start === null) start = seq;
      end = seq;
    }
  }
  if (start !== null) spans.push([start, end]);
  return spans.sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, 3);
}

// ── the NO_GAIN memory ───────────────────────────────────────────────────────

/** A15's loop breaker: one NO_GAIN verdict per span content, per session. */
export class NoGainMemory {
  private readonly seen = new Map<string, Set<string>>();

  /** Records a verdict; returns false when it was already remembered. */
  remember(sessionId: string, sourceHash: string): boolean {
    const set = this.seen.get(sessionId) ?? new Set<string>();
    if (set.has(sourceHash)) return false;
    set.add(sourceHash);
    while (set.size > 128) set.delete(set.values().next().value as string);
    this.seen.set(sessionId, set);
    return true;
  }

  recalls(sessionId: string, sourceHash: string): boolean {
    return this.seen.get(sessionId)?.has(sourceHash) ?? false;
  }

  /** On a successful commit the span is gone; its verdict is moot. */
  forget(sessionId: string, sourceHash: string): void {
    this.seen.get(sessionId)?.delete(sourceHash);
  }
}

export function createNoGainMemory(): NoGainMemory {
  return new NoGainMemory();
}

/**
 * C1 calibration (the value lives in `history/users.ts`, beside the listing
 * that shares it): a real user node is not automatically a requirement.
 *
 * Measured on the 2026-10-08 session, the real user nodes are mostly nudges —
 * "." (1 char), "继续" (2), "继续吧" (3), "重启过了" (4) — while the ones that
 * actually carry a constraint are longer ("执行压缩，压到100k以内", 13;
 * "笨蛋小肥鱼我是问你压缩的设计", 14). Demanding a user requirement for a bare
 * nudge is what pushed the agent to attribute a plugin snapshot to the user;
 * this threshold removes the demand instead of papering over it.
 *
 * Re-exported here because this module exported it first, and because it is
 * calibration, not law — same status as MIN_GAIN_RATIO.
 */
export { MIN_SUBSTANTIVE_USER_CHARS } from './history/users.js';

/** Real user nodes in a span, and which of them carry retainable content. */
export interface UserSpanReading {
  readonly userSeqs: readonly number[];
  readonly substantiveUserSeqs: readonly number[];
}

/**
 * Read the span's real user nodes straight from the log.
 *
 * "Real user" is `source.kind === 'user'` and nothing else — the same single
 * criterion `readUserAdmissionSeq` uses, so the protection boundary and this
 * review can never disagree about who the user is. A node with attachments is
 * substantive regardless of text length: an attached file is content.
 *
 * The scan itself is `history/users.ts`: one criterion, one implementation, so
 * the listing a caller reads and the gate that refuses its summary cannot drift
 * apart. This is the gate's view of it — seqs only, no text.
 */
export function readSpanUserInput(session: Session, seqs: readonly number[]): UserSpanReading {
  const view = readSpanUserMessages(session, seqs, {withText: false});
  return {userSeqs: view.seqs, substantiveUserSeqs: view.substantiveSeqs};
}

// ── compact ──────────────────────────────────────────────────────────────────

export interface CompactParams {
  readonly operationId: string;
  readonly candidateId: string;
  readonly snapshotId: string;
  /** What the chosen candidate listed; echoed back verbatim. */
  readonly sourceSeqs: readonly number[];
  /** #13: pure stale-output spans may omit the handwritten summary. */
  readonly summary?: SummaryDraft;
  /** #13: build the summary mechanically from span facts (stale-output only). */
  readonly autoDraft?: boolean;
  /** Who wrote the summary, for the receipt. Defaults mark an agent author. */
  readonly provider?: string;
  readonly model?: string;
}

/** C4: one batch item the preflight refused, with the field to fix. */
export interface RejectedItem {
  readonly index: number;
  readonly operationId: string;
  readonly code: string;
  /** The summary field the refusal names, when the validator named one. */
  readonly field?: string;
  readonly message: string;
}

export interface CompactOutcome {
  readonly receipt: CompressionReceipt;
  readonly gain: GainEstimate;
  /** Present only when the receipt is committed; needs the summary event seq. */
  readonly summaryBlock: SummaryBlock | null;
  readonly completedByHost: readonly string[];
  readonly quality?: Readonly<Record<string, unknown>>;
}

export interface CompactDeps extends TransactionDeps {
  readonly pinnedSeqsNow?: () => readonly number[];
  readonly noGain?: NoGainMemory;
  readonly pinnedSeqs?: readonly number[];
  /** Host-controlled scope; model parameters never choose the filesystem root. */
  readonly evidenceRoot?: string;
}

export interface CompactionPreview {
  readonly mode: 'preview';
  readonly writes: 0;
  readonly commitReady: boolean;
  readonly snapshotId: string;
  readonly sourceSeqs: readonly number[];
  readonly gain: GainEstimate;
  /**
   * Real user nodes this submission must cover, as the gate will read them.
   *
   * Seqs only: the openings already rode along with `candidates`, and a dry run
   * that repeats 12k of text teaches nothing new.
   */
  readonly spanUserMessages: { seqs: readonly number[]; substantiveUserSeqs: readonly number[]; note: string };
  /**
   * WP13: 只回答「会不会过」，不回显摘要正文。
   *
   * 这里原本返回 `summaryPreview`（完整序列化文本，最多 12000 字符）。实测一次
   * 整理要跑二十多次 preview，每次几千字符回显，等于把刚压下去的上下文又灌回来——
   * preview 本是省钱的手段，却成了花钱的大头。
   *
   * 判断需不需要改摘要，靠的是下面的 gate 与各项计数，而不是再读一遍自己刚写的
   * 正文。要看最终文本，提交回执里的 summaryBlock 才是权威。
   */
  readonly gate: {
    readonly ok: boolean;
    /** 'passed' 全部闸门通过；否则是第一处拒绝的字段名。 */
    readonly code: 'passed' | string;
    /** WP13: 程序附加的硬令牌条数（不是要求模型抄写的清单）。 */
    readonly hardTokens: { readonly path: number; readonly version: number; readonly constant: number; readonly hex64: number; readonly total: number };
    readonly summaryChars: number;
    /** 摘要正文自身的体积，用于判断「是不是写太长了」，无需读回全文。 */
    readonly summaryTextTokens: number;
  };
  readonly surface: { beforeCount: number; afterCount: number; replacementAt: number; retainedCount: number };
  readonly quality: Record<string, unknown>;
  readonly evidenceRefs: SummaryBlock['evidenceRefs'];
  readonly protection: readonly {seq: number; reasons: readonly ProtectionReason[]}[];
  readonly note: string;
}

/**
 * WP13: 按类别统计块里已附加的硬令牌条数。
 *
 * 只是给预览用的读数——它不参与任何判定，所以「数错了」最多让人多看一眼，
 * 不会制造错误拒绝。
 */
function countHardTokens(block: SummaryBlock, label: HardTokenLabel): number {
  return (block.hardTokens ?? []).filter(entry => entry.label === label).length;
}

function summaryEventSeq(session: Session, fromSeq: number): number | null {
  for (const event of session.snapshotEvents()) {
    if (event.seq < fromSeq) continue;
    if (event.type === 'compaction/summary') return event.seq;
  }
  return null;
}

/**
 * §7.1 `forge_context compact`: review, price, and commit ONE candidate.
 *
 * Order (§6.1 steps 2–5, with CC01's measured reorderings):
 *   snapshot id → candidate re-derivation → NO_GAIN memory → review →
 *   protection → benefit gate → the official transaction.
 *
 * Every refusal before `commitCompaction` is zero-write by construction; the
 * transaction owns everything from `admitCandidate` inward.
 */
async function processSummary(
  deps: CompactDeps,
  session: Session,
  params: CompactParams,
  signal?: AbortSignal,
  preview = false,
  batchSnapshotId?: string,
): Promise<CompactOutcome | CompactionPreview> {
  signal?.throwIfAborted();
  if (params.autoDraft !== true && (!params.summary || typeof params.summary !== 'object' || Array.isArray(params.summary))) throw new ForgeContextError('INVALID_SUMMARY','summary must be an object',{nextAction:'report-to-user'});
  if (params.summary !== undefined) for (const key of ['requirements','decisions','openIssues','evidenceRefs','taskRefs'] as const) {
    if (params.summary[key] !== undefined && !Array.isArray(params.summary[key])) throw new ForgeContextError('INVALID_SUMMARY',`${key} must be an array`,{nextAction:'report-to-user'});
  }
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(params.operationId)) throw new ForgeContextError('INVALID_SUMMARY', 'a stable operationId is required', { nextAction: 'report-to-user' });
  const inputHash = inputHashOf(params);
  const previous = readLedger(session.snapshotEvents()).get(params.operationId)?.[0];
  if (previous) {
    if (preview) throw new ForgeContextError('OPERATION_CONFLICT', '此 operationId 已有落盘记录；预览不会重放或刷新事务，请核对原回执。', {nextAction:'re-observe-log'});
    if (previous.metadata?.['inputHash'] !== inputHash) throw new ForgeContextError('OPERATION_CONFLICT', 'operationId already belongs to a different request', { nextAction: 'report-to-user' });
    const stored = previous.metadata;
    const block = stored['summaryBlock'] as SummaryBlock;
    const serialized = serializeSummary(block);
    const receipt = await commitCompaction(deps, session, { operationId: params.operationId,
      candidate: { candidateId: params.candidateId, snapshotId: params.snapshotId, sourceSeqs: params.sourceSeqs },
      summary: serialized.content, summaryText: serialized.text, provider: params.provider ?? (params.autoDraft ? MECHANICAL_DRAFT_PROVIDER : 'dsh-forge-context'),
      model: params.model ?? 'agent-authored', maxTokens: 0, usage: {} }, signal);
    return { receipt, gain: stored['gain'] as GainEstimate, summaryBlock: { ...block, blockId: summaryBlockId(previous.summarySeq) }, completedByHost: ['replayed'],...(stored['quality']?{quality:stored['quality'] as Record<string, unknown>}:{}) };
  }

  // 1. The boundary check (C5): the candidate lives or dies by SPAN identity —
  //    a new real user input invalidates it, an agent advancing Forge tasks
  //    inside it does not. Whether its nodes are still a contiguous surface
  //    slice is decided precisely by admitCandidate below, so it is not
  //    duplicated here with a coarse session-wide counter.
  const snapshot = readContextSnapshot(session);
  const spanId = computeSpanId(snapshot);
  const submittedSpan = batchSnapshotId ?? params.snapshotId;
  // WP1: 这里原先要求提交的 snapshotId 与本轮 span 身份逐字相同，于是任何一条新
  // 用户消息都会让刚签发的候选作废——实测一次整理里 9 次提交全被它挡在外面，而
  // 那些候选其实仍然可用（seq 都还在面上）。真正该拦的是「身份混用」：把 status
  // 的 snap: 当成提交用的 span:。span 变化本身不再拒单，可用性交给 admitCandidate
  // 逐 seq 判定：全在面且未被遮蔽即可用。
  if (submittedSpan !== undefined && submittedSpan !== spanId && submittedSpan === computeSnapshotId(snapshot)) {
    throw new ForgeContextError('STALE_SNAPSHOT', `提交的 snapshotId 是 status 的 snap: 身份（${submittedSpan}），不是候选的 span: 身份（${spanId}）。二者不能混用：提交只认 candidates 返回的 span:，或干脆省略 snapshotId、只给 candidateId。`, {
      nextAction: 'refresh-candidates',
      detail: {
        mismatch: 'snap-vs-span',
        submitted: submittedSpan,
        spanId,
        reportedByStatus: computeSnapshotId(snapshot),
      },
    });
  }

  // 2. The candidate is re-derived, not trusted: same seqs must still form a
  //    listed candidate under the same id. "candidateId 不是权限，提交时仍校验".
  // N1: this gate used to answer every cause with the same sentence, so a
  // missing sourceSeqs (the host preview path did not backfill it), a stale
  // snap: id and an unknown candidateId were indistinguishable. Name the
  // exact field, both values, and what to submit instead.
  const match = issued.get(session)?.get(params.candidateId);
  if (match === undefined) {
    throw new ForgeContextError('STALE_SNAPSHOT', `candidateId ${params.candidateId} 不在当前签发缓存中（重启或缓存淘汰后先跑 candidates）`, {
      nextAction: 'refresh-candidates',
      detail: { mismatch: 'unknown-candidateId', submittedCandidateId: params.candidateId, issued: issued.get(session)?.size ?? 0 },
    });
  }
  // WP1: snapshotId 不再参与一致性判定——它随新用户消息变化，而候选是否可用与
  // 此无关（seq 全在面且未被遮蔽才作数）。只剩手拼 sourceSeqs 与签发不符是真错误。
  const mismatch = (match.sourceSeqs.length !== params.sourceSeqs.length
      || !match.sourceSeqs.every((seq, i) => seq === params.sourceSeqs[i]) ? 'sourceSeqs'
    : null) as 'snapshotId' | 'sourceSeqs' | null;
  if (mismatch !== null) {
    // The seq-level diff is the whole point: "issued=..." alone reads as a wall
    // of numbers, and in the field that is exactly what pushed a caller to
    // "prepend the missing tool-calls" for nine rounds.
    const extra = mismatch === 'sourceSeqs' ? params.sourceSeqs.filter((seq) => !match.sourceSeqs.includes(seq)) : [];
    const lost = mismatch === 'sourceSeqs' ? match.sourceSeqs.filter((seq) => !params.sourceSeqs.includes(seq)) : [];
    const reordered = mismatch === 'sourceSeqs' && extra.length === 0 && lost.length === 0;
    const diff = mismatch === 'snapshotId' ? ''
      : `；${extra.length} 项多出（${extra.slice(0, 8).join(',') || '无'}），${lost.length} 项缺失（${lost.slice(0, 8).join(',') || '无'}）${reordered ? '，顺序被打乱' : ''}。多出的 seq 往往已不在 surface 上——补 tool-call 解决不了它`;
    throw new ForgeContextError('STALE_SNAPSHOT', `提交的 ${mismatch} 与签发候选不一致${diff}。把 sourceSeqs 整个省略、只给 candidateId 亦可（宿主从签发候选回填）；snapshotId 须用 candidates 报的 span: 身份（status 报的 snap: 是另一套身份，勿混用）`, {
      nextAction: 'refresh-candidates',
      detail: {
        mismatch,
        submittedCandidateId: params.candidateId,
        ...(mismatch === 'snapshotId' ? {submittedSnapshotId: params.snapshotId, issuedSnapshotId: match.snapshotId} : {}),
        ...(mismatch === 'sourceSeqs' ? {submittedSeqs: params.sourceSeqs, issuedSeqs: match.sourceSeqs, extra, missing: lost, reordered} : {}),
        issued: issued.get(session)?.size ?? 0,
        hint: '省略 sourceSeqs，只传 candidateId + snapshotId + operationId；确实要改范围就用 candidates 新签发一个候选，不要手拼。',
      },
    });
  }
  // 3. A15's loop breaker: a span already judged no-gain is answered from
  //    memory, without re-pricing and without touching anything.
  const gainKey = createHash('sha256').update(match.sourceHash + JSON.stringify(canonical(params.autoDraft ? {autoDraft: true} : params.summary))).digest('hex');
  if (!preview && deps.noGain?.recalls(session.id, gainKey) === true) {
    throw new ForgeContextError('NO_GAIN', 'this exact span was already evaluated as no-gain; a changed span gets a fresh verdict', {
      nextAction: 'refresh-candidates',
      detail: { sourceHash: match.sourceHash },
    });
  }

  // 4. Review against the real span (A14).
  const index: BlockIndex = buildBlockIndex(session);
  const blocks = params.sourceSeqs
    .map((seq) => index.bySeq.get(seq) ?? null)
    .filter((block): block is NonNullable<typeof block> => block !== null);
  admitCandidate(session, params, signal);
  if (spanHash(params.sourceSeqs.map(String).concat(blocks.map(b => b.text))) !== match.sourceHash)
    throw new ForgeContextError('STALE_SNAPSHOT', 'the selected content changed', { nextAction: 'refresh-candidates' });
  const inherited: SummaryBlock[] = [];
  const ledger = [...readLedger(session.snapshotEvents()).values()].flat();
  for (const seq of params.sourceSeqs) {
    const e = session.eventAt(seq), data = e?.data as {source?: {kind?: string; compactionId?: string}} | undefined;
    if (data?.source?.kind !== 'compact-checkpoint') continue;
    const ancestor = ledger.find(row => row.compactionId === data.source?.compactionId)?.metadata?.['summaryBlock'] as SummaryBlock | undefined;
    if (!ancestor) throw new ForgeContextError('PROTECTED_RANGE', 'legacy summary has no retained-constraint record; keep it intact', { nextAction: 'narrow-range' });
    const entry = ledger.find(row => row.compactionId === data.source?.compactionId);
    inherited.push({ ...ancestor, blockId: entry ? summaryBlockId(entry.summarySeq) : ancestor.blockId });
  }
  const merge = <T>(values: readonly T[]): T[] => [...new Map(values.map(value => [JSON.stringify(canonical(value)), value])).values()];
  // #13：纯 stale-output 允许 autoDraft——机械草稿由区间事实生成，过同一道
  // reviewSummary 门。有实质用户消息或任务阶段的候选不适用（需要语义摘要）。
  const userInput = readSpanUserInput(session, params.sourceSeqs);
  let baseDraft: SummaryDraft;
  if (params.autoDraft) {
    if (!mechanicalDraftEligible(userInput.substantiveUserSeqs, match.stageRefs.length))
      throw new ForgeContextError('INVALID_SUMMARY', 'autoDraft 仅适用于无实质用户消息、无任务阶段的 stale-output 候选；此候选需要手写 summary。', {nextAction: 'revise-summary'});
    baseDraft = buildMechanicalDraft(params.sourceSeqs, blocks, blocks.reduce((sum, b) => sum + approxTokens(b.text), 0));
  } else {
    baseDraft = params.summary!;
  }
  // 0.0.8：继承条目先过 superseded 过滤再并入——被显式淘汰的需求不再代代相传。
  // 用未校验值过滤是安全的：非法声明随后被 reviewSummary 拒绝，整笔不落盘。
  const supersededSet = new Set<number>(
    Array.isArray(baseDraft.supersededRequirements) ? baseDraft.supersededRequirements.filter(Number.isSafeInteger) : []);
  const inheritedRequirements = filterSuperseded(inherited.flatMap(b => b.requirements), supersededSet);
  const supersededIssueSet = new Set<string>(
    Array.isArray(baseDraft.supersededOpenIssues)
      ? baseDraft.supersededOpenIssues.filter((issue): issue is string => typeof issue === 'string').map(issue => issue.trim()).filter(Boolean)
      : []);
  const inheritedOpenIssues = filterSupersededOpenIssues(inherited.flatMap(b => b.openIssues), supersededIssueSet);
  const draft = { ...baseDraft,
    requirements: merge([...inheritedRequirements, ...(baseDraft.requirements ?? []),
      ...(snapshot.todos.state === 'known' ? snapshot.todos.value.filter(t => t.criteria && match.stageRefs.some(r => r.taskId === t.taskId)).map(t => ({origin:'project' as const,text:`任务 ${t.taskId} 验收：${t.criteria}`})) : [])]),
    decisions: merge([...inherited.flatMap(b => b.decisions), ...(baseDraft.decisions ?? [])]),
    openIssues: merge([...inheritedOpenIssues, ...(baseDraft.openIssues ?? [])]),
    evidenceRefs: merge([...inherited.flatMap(b => b.evidenceRefs), ...(baseDraft.evidenceRefs ?? [])]),
    taskRefs: merge([...inherited.flatMap(b => b.taskRefs), ...(baseDraft.taskRefs ?? [])]),
  };
  const sourceRefs: SourceRef[] = blocks.map((block) => block.sourceRef);
  const hostTaskRefs: SummaryTaskRef[] = match.stageRefs
    .filter((ref) => ref.taskId !== null)
    .map((ref) => ({ taskId: ref.taskId, status: ref.status, completedBy: 'host' as const }));
  // R3-1: refs the PARENT ledger already proved real when it committed. They
  // cannot appear in this candidate's span, so they get their own allowance.
  const inheritedUserSeqs = [...new Set(inherited.flatMap(b => b.requirements
    .filter(r => r.origin === 'user').flatMap(r => r.sourceRefs ?? [])))];
  // R3-3: an accused node identifies itself — kind/producer/first 200 chars
  // from the block index, so a refusal is self-explanatory without a read.
  const describeSeq = (seq: number) => {
    const block = index.bySeq.get(seq);
    if (block === undefined) return null;
    const producer = (block.sourceRef as {producer?: string} | undefined)?.producer;
    return { kind: block.kind, ...(producer !== undefined ? { producer } : {}), excerpt: block.text.slice(0, 200) };
  };
  // #14: hex64 死令牌机械清洗——收集候选路径（草稿 files、证据路径、正文路径令牌），
  // 对仍存在的文件算当前 sha256；集合外的 hex64 在进摘要块前被滤掉。
  const livenessPaths = new Set<string>();
  for (const p of [...(baseDraft.files ?? []), ...(draft.evidenceRefs ?? []).flatMap(r => (typeof r.path === 'string' ? [r.path] : []))]) livenessPaths.add(p);
  for (const b of blocks) for (const m of b.text.matchAll(/(?:[A-Za-z]:\\[^\s"'`，。；）】]+|\/[\w.-]+(?:\/[\w.-]+){2,})/g)) livenessPaths.add(m[0]);
  const hashLiveHex64 = (paths: ReadonlySet<string>, root?: string): ReadonlySet<string> | undefined => {
    const out = new Set<string>();
    let checked = 0;
    let hashed = 0;
    for (const raw of paths) {
      if (checked >= 60) break;
      const p = diskPath(raw, root);
      if (p === null) continue;
      let st; try { st = statSync(p); } catch { continue; }
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      checked += 1;
      try {
        out.add(createHash('sha256').update(readFileSync(p)).digest('hex'));
        hashed += 1;
      } catch { /* 读不了：不能自证存活，但也不等于“所有哈希都死” */ }
    }
    // No file was actually hashed: the probe is blind, not a verdict that every
    // hex64 is dead. Returning undefined keeps reviewSummary's documented
    // "probe absent => do not filter" behavior.
    return hashed === 0 ? undefined : out;
  };
  const hex64Liveness = hashLiveHex64(livenessPaths, deps.evidenceRoot);
  // 0.0.8：path 令牌存活探针（外部审计二轮：旧检查点的死路径代代转抄成滚雪球）。
  // 三态：diskPath 映射不到本地盘（URL、代码内相对引用）→ 保留（不猜死活）；
  // 映射到本地盘且 stat 成功 → 存活；映射到本地盘但 stat 失败 → 死令牌，滤出 hardTokens。
  const spanTextsForProbe = params.sourceSeqs.map(seq => index.bySeq.get(seq)?.text ?? '');
  const pathLiveness = new Set(extractHardTokenEntries(spanTextsForProbe)
    .filter(e => e.label === 'path')
    .map(e => e.value)
    .filter(raw => {
      const p = diskPath(raw, deps.evidenceRoot);
      if (p === null) return true;
      try { statSync(p); return true; } catch { return false; }
    }));
  const reviewed = reviewSummary(draft, {
    sourceSeqs: [...params.sourceSeqs, ...inherited.flatMap(b => b.sourceRefs.map(r => r.seq)), ...inherited.flatMap(b => b.requirements.flatMap(r => r.sourceRefs ?? []))],
    sourceHash: match.sourceHash,
    sourceRefs,
    parentBlockIds: inherited.map(block => block.blockId).filter(Boolean),
    spanContainsUserInput: userInput.userSeqs.length > 0,
    userInputSeqs: userInput.userSeqs,
    substantiveUserSeqs: userInput.substantiveUserSeqs,
    inheritedUserSeqs,
    inheritedOpenIssues: inherited.flatMap(b => b.openIssues),
    describeSeq,
    spanHalted: match.classification === 'halted-stage',
    hostTaskRefs,
    // WP6: 把本 span 各节点的原文交给校验器，pinned 才能逐字比对。
    nodeTexts: new Map(params.sourceSeqs.map(seq => [seq, index.bySeq.get(seq)?.text ?? ''])),
    // WP7: 遮蔽区间由真实 sourceSeqs 压缩而来，不由摘要作者自报。
    shadowedRanges: toClosedRanges(params.sourceSeqs),
    ...(hex64Liveness === undefined ? {} : { hex64Liveness }),
    pathLiveness,
  });
  throwIfRefused(reviewed);
  const review = { ...reviewed, block: { ...reviewed.block, evidenceRefs: verifyEvidenceRefs(reviewed.block.evidenceRefs, deps.evidenceRoot, signal) } };
  const quality = {semanticCompleteness:userInput.substantiveUserSeqs.length===0?'not-applicable':(review.block.requirements.some(r=>r.origin==='user')?'requirements-carried':'not-verified'),userOriginRequired:userInput.substantiveUserSeqs.length>0,
    substantiveUserSeqs:userInput.substantiveUserSeqs,
    userRequirements:review.block.requirements.filter(r=>r.origin==='user').length,
    inheritedRequirements:inherited.reduce((n,b)=>n+b.requirements.length,0),retainedRequirements:review.block.requirements.length,
    inheritedOpenIssues:inherited.reduce((n,b)=>n+b.openIssues.length,0),retainedOpenIssues:review.block.openIssues.length,
    hostAcceptanceCount:snapshot.todos.state==='known'?snapshot.todos.value.filter(t=>t.criteria&&match.stageRefs.some(r=>r.taskId===t.taskId)).length:0,
    hostAcceptanceUnknownFor:match.stageRefs.filter(r=>r.status==='done'&&(snapshot.todos.state!=='known'||!snapshot.todos.value.some(t=>t.taskId===r.taskId&&t.criteria))).map(r=>r.taskId),
    currentFileHashes:review.block.evidenceRefs.filter(r=>r.validity==='current').length};

  // 5. Serialize (A16 framing) and price the whole text, not just the body.
  const serialized = serializeSummary(review.block);
  const gain = estimateGain(match.estimatedTokens, serialized.text, match.prunableTokens);
  if (!preview && !gain.passes) {
    deps.noGain?.remember(session.id, gainKey);
    // WP2: a span that is mostly old tool output has a cheaper next move than
    // hunting for a narrower range — say which case this is.
    const prunable = gain.prunableTokens ?? 0;
    throw new ForgeContextError('NO_GAIN', `${describeGainShortfall(gain)}${prunable > 0 ? `；另外该 span 内约 ${prunable} tokens 是可裁的工具结果——先裁再压通常比换 span 划算` : ''}`, {
      nextAction: 'refresh-candidates',
      detail: {
        spanTokens: gain.spanTokens,
        summaryTokens: gain.summaryTokens,
        reclaimed: gain.reclaimed,
        ratio: Number(gain.ratio.toFixed(4)),
        thresholds: { minRatio: 0.15, minTokens: 256 },
        ...(prunable > 0 ? {
          prunableTokens: prunable,
          reclaimedIfPruned: gain.spanTokens - prunable - gain.summaryTokens,
          note: 'prunableTokens 为同口径正文估算中的 tool-result 部分；裁剪由宿主 tool-result-pruner 执行（默认只裁超过 8192 字符的结果，保留首 4096 尾 1024），与本插件的摘要收益分别计数，不可相加。',
        } : {}),
      },
    });
  }

  // 6. Protection re-check with the CURRENT set, then the official transaction.
  const currentPins=deps.pinnedSeqsNow?.()??deps.pinnedSeqs;
  const protection = computeProtection(session, snapshot, currentPins === undefined ? {} : { pinnedSeqs: currentPins });
  const protectedSeqs = spansProtected(protection, params.sourceSeqs);
  if (protectedSeqs.length > 0) {
    throw new ForgeContextError('PROTECTED_RANGE', 'the span now includes protected nodes', {
      nextAction: 'narrow-range',
      detail: {
        protectedSeqs,
        reasons: protection.entries
          .filter((entry) => protectedSeqs.includes(entry.seq))
          .flatMap((entry) => entry.reasons),
      },
    });
  }

  const candidate: CandidateSpan = {
    candidateId: params.candidateId,
    snapshotId: params.snapshotId,
    sourceSeqs: params.sourceSeqs,
  };

  const beforeSeq = session.seq;
  if (preview) {
    const beforeCount = session.surface.nodes.length;
    return { mode:'preview', writes:0, commitReady:gain.passes, snapshotId:spanId, sourceSeqs:[...params.sourceSeqs], gain,
      spanUserMessages:{seqs:userInput.userSeqs,substantiveUserSeqs:userInput.substantiveUserSeqs,
        note:'本次提交必须覆盖的真实用户节点（判据 source.kind 单一，与保护边界同源）；正文开头见 candidates 的 userMessages，全文用 read {seq}。'},
      gate:{ ok:gain.passes, code:gain.passes?'passed':'NO_GAIN',
        hardTokens:{ path:countHardTokens(review.block,'path'), version:countHardTokens(review.block,'version'),
          constant:countHardTokens(review.block,'constant'), hex64:countHardTokens(review.block,'hex64'),
          total:review.block.hardTokens?.length??0 },
        summaryChars:serialized.text.length, summaryTextTokens:gain.summaryTokens },
      surface:{beforeCount,afterCount:beforeCount-params.sourceSeqs.length+1,replacementAt:session.surface.nodes.indexOf(params.sourceSeqs[0]!),retainedCount:beforeCount-params.sourceSeqs.length},
      quality,
      evidenceRefs:review.block.evidenceRefs, protection:protection.entries,
      note:'只读预览：不写日志、不调用模型、不保留执行许可。提交时重新检查状态与文件哈希；sourceSeqs 是将被遮蔽的精确列表，原文仍可按 seq 读取。语义完整性仍需核对原文。' };
  }
  const receipt = await commitCompaction(deps, session, {
    operationId: params.operationId,
    candidate,
    summary: serialized.content,
    provider: params.provider ?? (params.autoDraft ? MECHANICAL_DRAFT_PROVIDER : 'dsh-forge-context'),
    model: params.model ?? 'agent-authored',
    maxTokens: match.summaryBudgetTokens,
    usage: { kind: 'agent-authored', spanTokens: gain.spanTokens, summaryTokens: gain.summaryTokens },
    summaryText: serialized.text,
    metadata: { inputHash, candidate, summaryBlock: review.block, gain, quality },
  }, signal);

  if (receipt.status === 'committed') {
    deps.noGain?.forget(session.id, gainKey);
    const seq = summaryEventSeq(session, beforeSeq);
    return {
      receipt,
      gain,
      summaryBlock: seq === null ? null : { ...review.block, blockId: summaryBlockId(seq) },
      completedByHost: review.completedByHost,
      quality,
    };
  }
  return { receipt, gain, summaryBlock: null, completedByHost: review.completedByHost, quality };
}

export function compactWithSummary(deps: CompactDeps, session: Session, params: CompactParams, signal?: AbortSignal): Promise<CompactOutcome> {
  return processSummary(deps, session, params, signal, false) as Promise<CompactOutcome>;
}
export function previewCompaction(deps: CompactDeps, session: Session, params: CompactParams, signal?: AbortSignal): Promise<CompactionPreview> {
  return processSummary(deps, session, params, signal, true) as Promise<CompactionPreview>;
}

/** One model call, independent durable transactions. No public snapshot bypass. */
export async function compactBatchWithSummaries(
  deps: CompactDeps, session: Session, requests: readonly CompactParams[], signal?: AbortSignal,
  afterCommit?: (outcome: CompactOutcome) => Promise<boolean>,
) {
  if (!Array.isArray(requests) || requests.length < 1 || requests.length > MAX_COMPACT_BATCH)
    throw new ForgeContextError('INVALID_SPAN','compact_batch 需要 1–8 个候选',{nextAction:'refresh-candidates'});
  const operations = new Set<string>(), seqs = new Set<number>();
  for (const request of requests) {
    if (operations.has(request.operationId) || request.sourceSeqs.some((s:number)=>seqs.has(s)))
      throw new ForgeContextError('INVALID_SPAN','批次 operationId 必须唯一，候选不得重叠',{nextAction:'refresh-candidates'});
    operations.add(request.operationId); request.sourceSeqs.forEach((s:number)=>seqs.add(s));
  }
  // Preflight EVERY item before the first write, and collect every verdict.
  //
  // C3/C4: this loop used to rethrow on the first bad item, so an 8-item batch
  // took up to 8 round trips and the caller never learned which items were
  // fine. Measured on 2026-10-08: two batches each returned `commits: 0` with a
  // single `items[3]` / `items[1]` complaint.
  //
  // The verdicts are collected, but the write stays all-or-nothing. A refused
  // preflight writes nothing and names every broken item AND every item that
  // passed, so one round trip fixes them together and the caller resubmits just
  // the good ones. The atomicity is deliberate: a half-applied batch would make
  // the caller reconcile two kinds of outcome from a single call, and the
  // measured complaint was about round trips, not about wanting partial writes.
  const ledger = readLedger(session.snapshotEvents());
  const initialSnapshot=computeSpanId(readContextSnapshot(session));
  const rejected: RejectedItem[] = [];
  const validItems: number[] = [];
  for (let i=0;i<requests.length;i++) {
    const request = requests[i]!;
    const prior = ledger.get(request.operationId)?.[0];
    if (prior) {
      if (prior.metadata?.['inputHash'] !== inputHashOf(request))
        rejected.push({index:i,operationId:request.operationId,code:'OPERATION_CONFLICT',message:'operationId 参数与账本不同；该 ID 已属于另一份请求，换 ID 或在原会话重放。'});
      else validItems.push(i);
      continue;
    }
    try {
      const preview = await previewCompaction(deps,session,request,signal);
      if (!preview.commitReady) throw new ForgeContextError('NO_GAIN','候选没有足够收益',{nextAction:'revise-summary'});
      validItems.push(i);
    } catch (error) {
      const code = String((error as {code?:string})?.code ?? 'BATCH_FAILED');
      const detail = (error as {detail?:{field?:string;allRefusals?:{field:string}[]}})?.detail;
      const field = detail?.field ?? detail?.allRefusals?.[0]?.field;
      rejected.push({index:i,operationId:request.operationId,code,...(field?{field}:{}),message:String((error as Error)?.message??error)});
    }
  }
  // R3-2: partial commit. The #10 round kept this atomic on the argument that
  // a half-applied batch makes the caller reconcile two outcome kinds. Three
  // more field rounds measured the other side: one bad item out of eight made
  // the caller REWRITE seven good summaries on every retry — the most
  // expensive artefact (the summaries) was exactly what atomicity kept
  // spending. Preflight still reports every verdict in one round trip; the
  // difference is that the good items now commit in the SAME call, and only
  // the named bad items wait for a fix. All-bad stays a zero-write refusal.
  if (rejected.length > 0 && validItems.length === 0) {
    const listed = rejected.map(r=>`items[${r.index}] ${r.code}${r.field?` (${r.field})`:''}: ${r.message.slice(0,300)}`).join('\n');
    throw new ForgeContextError(rejected.length === 1 && rejected[0]!.code === 'OPERATION_CONFLICT' ? 'OPERATION_CONFLICT' : 'INVALID_SUMMARY',
      `compact_batch 有 ${rejected.length}/${requests.length} 项预检未通过，未写入任何内容：\n${listed}`,
      {nextAction:'revise-summary', detail:{rejected, validItems, rejectedItems:rejected.map(r=>r.index)}});
  }
  const partial = rejected.length > 0;
  const rejectedSet = new Set(rejected.map(r=>r.index));
  const outcomesByIndex = new Map<number, CompactOutcome>();
  // 0.0.8 tail-first：先 exchange 靠后的段——每段替换只断其后前缀，尾部先动使
  // 中断时留下的表面状态对 KV 前缀最友好（外部审计二轮）。报告序仍按 items 原序。
  // tailOf 防御空 sourceSeqs：Math.max(...[]) 是 -Infinity，两两相减得 NaN，
  // 比较器返回 NaN 时排序退化成未定义顺序。空 span 本应在预检被拒，这里让防御
  // 不依赖那条不变量。
  const tailOf = (r: { readonly sourceSeqs: readonly number[] }): number =>
    r.sourceSeqs.length > 0 ? Math.max(...r.sourceSeqs) : -1;
  const commitOrder = requests
    .map((_, i) => i)
    .filter(i => !rejectedSet.has(i))
    .sort((a, b) => tailOf(requests[b]!) - tailOf(requests[a]!));
  let expected = initialSnapshot;
  let stoppedReason: string | null = partial
    ? `部分提交：${rejected.length} 项预检未通过已点名（见 rejected），其余项正常落盘；修正后只重提坏项。`
    : null;
  let failure: {index:number;code:string;message:string} | null = null;
  for (const originalIndex of commitOrder) {
    const request=requests[originalIndex]!, before=readContextSnapshot(session);
    try {
      signal?.throwIfAborted();
      if (computeSpanId(before)!==expected) throw new ForgeContextError('STALE_SNAPSHOT','批次间用户输入已变化（span 身份失效）',{nextAction:'refresh-candidates'});
      const result=await processSummary(deps,session,request,signal,false,expected) as CompactOutcome;
      outcomesByIndex.set(originalIndex, result);
      if(result.receipt.status!=='committed'||result.receipt.durability!=='confirmed') {stoppedReason='回执未确认，停止剩余批次；请核对已提交项。';break;}
      const after=readContextSnapshot(session), replay=ledger.has(request.operationId);
      // The invariant a batch must hold: exactly THIS transaction advanced the
      // replacement generation, and the span identity did not move (no new user
      // input landed mid-flush). Task/focus progress is deliberately NOT checked
      // here — it is the work being compressed, not a reason to abort.
      if (after.replaceGeneration!==before.replaceGeneration+(replay?0:1) ||
          computeSpanId(after)!==computeSpanId(before)) {
        stoppedReason='提交期间用户输入或表面发生了额外变化；已完成项保留，剩余候选请刷新。';break;
      }
      expected=computeSpanId(after);
      if (afterCommit && !await afterCommit(result)) {stoppedReason='宿主复测已达目标或维护状态变化，停止剩余候选。';break;}
    } catch(error) {
      failure={index:originalIndex,code:signal?.aborted?'CANCELLED':String((error as {code?:string})?.code??'BATCH_FAILED'),message:String((error as Error)?.message??error)};
      stoppedReason='批次已停止；已确认项不会回滚，未提交项需核对后重试。';break;
    }
  }
  const outcomes = [...outcomesByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, o]) => o);
  const committed = new Set(outcomes.map(o=>o.receipt.operationId));
  return {outcomes,requested:requests.length,processed:outcomes.length,
    rejected,validItems,...(partial ? {partial: true} : {}),
    rejectedItems:rejected.map(r=>r.index),
    note: partial
      ? '部分提交：通过预检的项已落盘（outcomes），被拒项见 rejected 点名字段；修正后只重提坏项，已落盘项的重提会被账本幂等重放。'
      : '全部项通过预检。',
    // Remaining = every request that produced no receipt this call: the named
    // bad items (fix then resubmit) and anything not reached after a stop.
    // Committed items replay idempotently if the caller resubmits them.
    remainingOperationIds:requests.filter(r=>!committed.has(r.operationId)).map(r=>r.operationId),stoppedReason,failure};
}

/** Keep the audit ledger full; avoid sending the summary and seq list back again. */
export function compactOutcomeView(outcome: CompactOutcome) {
  const {shadowedSeqs,...receipt}=outcome.receipt;
  return {receipt:{...receipt,...(shadowedSeqs?{shadowedCount:shadowedSeqs.length}:{})},gain:outcome.gain,
    summaryBlockId:outcome.summaryBlock?.blockId??null,quality:outcome.quality,
    completedByHost:outcome.completedByHost,
    note:'完整摘要与原文保留在日志；用 forge_context receipt {operationId} 查看，不在工具结果重复注入。'};
}

export function readCompressionReceipt(session: Session, operationId: string) {
  const entry=readLedger(session.snapshotEvents()).get(operationId)?.[0];
  if(!entry) throw new ForgeContextError('INVALID_SPAN','未找到此 operationId 的压缩账本',{nextAction:'re-observe-log'});
  return entry;
}

export function resolveCompactParams(session: Session, input: Partial<CompactParams> & {candidateId:string;operationId:string}): CompactParams {
  // N1: an explicit `sourceSeqs: []` is truthy and used to bypass the backfill
  // straight into the candidate-verification gate. Treat an empty list as
  // absent — the issued candidate is always authoritative for the seqs.
  const seqsGiven = input.sourceSeqs !== undefined && input.sourceSeqs.length > 0;
  const recorded=readLedger(session.snapshotEvents()).get(input.operationId)?.[0]?.metadata?.['candidate'] as CandidateSpan | undefined;
  const cached=(!seqsGiven||!input.snapshotId)?(recorded??issuedCandidate(session,input.candidateId)):undefined;
  return {operationId:input.operationId,candidateId:input.candidateId,snapshotId:input.snapshotId??cached!.snapshotId,sourceSeqs:seqsGiven?input.sourceSeqs!:cached!.sourceSeqs,summary:input.summary??{summary:''},autoDraft:input.autoDraft===true};
}

// ── pins ─────────────────────────────────────────────────────────────────────

export interface PinEntry {
  readonly seq: number;
  readonly purpose: string;
  readonly pinnedAt: number;
}

export interface PinResult {
  readonly pinned: readonly PinEntry[];
  readonly revision: number;
}

/**
 * §7.1 `pin`/`unpin`: user-pinned content becomes part of the hard protection
 * set via `ProtectionOptions.pinnedSeqs` (reason `'user-pinned'`).
 *
 * Unpinning can only ever remove a USER pin: hard protections exist because
 * the records say so, and this store is not a path around them. The revision
 * is the optimistic lock §7.1's `expectedRevision` checks.
 */
export class PinStore {
  private readonly entries = new Map<number, PinEntry>();
  private rev = 0;
  restore(result: PinResult): void {
    this.entries.clear();
    for (const entry of result.pinned) if (Number.isInteger(entry.seq) && typeof entry.purpose === 'string') this.entries.set(entry.seq, entry);
    this.rev = result.revision;
  }

  get revision(): number {
    return this.rev;
  }

  list(): readonly PinEntry[] {
    return [...this.entries.values()].sort((a, b) => a.seq - b.seq);
  }

  seqs(): readonly number[] {
    return this.list().map((entry) => entry.seq);
  }

  purposes(): ReadonlyMap<number, string> {
    return new Map([...this.entries.entries()].map(([seq, entry]) => [seq, entry.purpose] as const));
  }

  pin(seq: number, purpose: string, expectedRevision?: number): PinResult {
    this.checkRevision(expectedRevision);
    this.entries.set(seq, { seq, purpose, pinnedAt: Date.now() });
    this.rev += 1;
    return { pinned: this.list(), revision: this.rev };
  }

  /** Idempotent: unpinning something not pinned leaves the store unchanged. */
  unpin(seq: number, expectedRevision?: number): PinResult {
    this.checkRevision(expectedRevision);
    if (this.entries.delete(seq)) this.rev += 1;
    return { pinned: this.list(), revision: this.rev };
  }

  private checkRevision(expected: number | undefined): void {
    if (expected !== undefined && expected !== this.rev) {
      throw new ForgeContextError('OPERATION_CONFLICT', 'the pin store moved since it was read', {
        nextAction: 'report-to-user',
        detail: { expectedRevision: expected, currentRevision: this.rev },
      });
    }
  }
}

export function createPinStore(): PinStore {
  return new PinStore();
}
