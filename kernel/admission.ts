/**
 * CC01 admission: turn a candidate into a span the official transaction will
 * accept, or refuse before anything durable happens.
 *
 * Division of labour, measured rather than assumed (CC01 §1, §10.4, §10.5):
 *
 *   * The engine already validates its span and refuses bad ones. What it does
 *     NOT do is validate that the span equals what the AGENT chose, and it does
 *     not pre-check an aborted signal — `compactSurfaceRegion` runs
 *     `signal?.throwIfAborted()` only when `owner === null`, and a tool call can
 *     only ever take the `current-turn` path.
 *   * So "cancel before commit leaves zero writes" (A05) is unachievable by
 *     delegating. It has to happen HERE, before the engine is called at all.
 *   * The system head is a trap the engine's own range selector already avoids
 *     (`firstIdx = systemHead(...) === undefined ? 0 : 1`). Attempting to shadow
 *     it is refused only AFTER `compaction/summary` is durable, which leaves the
 *     orphan summary A02 forbids. Caught here, that failure never happens.
 *
 * Every check below runs before the first durable write, so a refusal is always
 * zero-write. That is the property A02 asks for.
 */

import { ForgeContextError } from './errors.js';
import { describeFault, pairingForRange } from './tool-pairing-local.js';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

/** What the agent proposed, as recorded in the candidate list. */
export interface CandidateSpan {
  readonly candidateId: string;
  readonly snapshotId: string;
  /** Exact ordered surface seqs, chosen by the agent. */
  readonly sourceSeqs: readonly number[];
}

/** A span the engine will accept, with the evidence for why. */
export interface AdmittedSpan {
  readonly candidateId: string;
  readonly snapshotId: string;
  readonly start: number;
  readonly end: number;
  readonly sourceSeqs: readonly number[];
  /** Surface index of the first node, after the system-head rule is applied. */
  readonly firstAllowedIndex: number;
}

/** The verdict as data: either the admitted span, or why it was refused. */
export type AdmissionVerdict =
  | { readonly ok: true; readonly span: AdmittedSpan }
  | AdmissionRefusal;

/** True when this seq is the session's system prompt head. */
export function isSystemHead(session: Session, seq: number): boolean {
  const event: SessionEvent | undefined = session.eventAt(seq);
  return event !== undefined && event.type === 'system/message';
}

/**
 * The lowest surface index a compaction may shadow.
 *
 * Index 0 holds the system prompt and "may be rewritten only by a
 * system/message over exactly that node" — a compaction replace is refused.
 * The kernel's own selector starts at 1 in that case; this mirrors it.
 */
export function firstShadowableIndex(session: Session): number {
  const head = session.surface.nodes[0];
  return head !== undefined && isSystemHead(session, head) ? 1 : 0;
}

/** A refusal as DATA, so the listing and the commit read the same verdict. */
export interface AdmissionRefusal {
  readonly ok: false;
  readonly code: ConstructorParameters<typeof ForgeContextError>[0];
  readonly message: string;
  readonly nextAction: ConstructorParameters<typeof ForgeContextError>[2]['nextAction'];
  /** Stable short discriminator; the model-facing listing echoes it verbatim. */
  readonly reason: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

function refuse(
  code: ConstructorParameters<typeof ForgeContextError>[0],
  message: string,
  nextAction: ConstructorParameters<typeof ForgeContextError>[2]['nextAction'],
  reason: string,
  detail?: Readonly<Record<string, unknown>>,
): AdmissionRefusal {
  return { ok: false, code, message, nextAction, reason, ...(detail === undefined ? {} : { detail }) };
}

/**
 * Decide, without throwing, whether a candidate is a committable span.
 *
 * THIS is the only place the slicing rule is written. `admitCandidate` throws
 * its refusal; `listCandidates` publishes it as `submittable` / `blockedBy`.
 * The measured failure this replaces: the listing ran the pairing guards only,
 * never the slice check, so a candidate could be announced `submittable: true`
 * and then refused `INVALID_SPAN` on submit (2026-10-19, three candidates with
 * `structureOnlySeqs`, an 8/8 batch refused after the summaries were written).
 * Two guards that agree today drift after one of them is fixed; one guard
 * cannot drift from itself.
 *
 * @param session - session whose authoritative surface is read.
 * @param candidate - the agent's proposal.
 */
export function admitVerdict(session: Session, candidate: CandidateSpan): AdmissionVerdict {
  const nodes = session.surface.nodes;
  if (candidate.sourceSeqs.length === 0) {
    return refuse('INVALID_SPAN', 'candidate selects no surface nodes', 'refresh-candidates', 'empty-span', {
      candidateId: candidate.candidateId,
    });
  }

  // 1. Every chosen seq must still be present. A seq that fell off the surface
  //    is the ordinary consequence of another compaction or a replacement.
  const missing = candidate.sourceSeqs.filter((seq) => !nodes.includes(seq));
  if (missing.length > 0) {
    // WP1: 这是「候选引用的节点已不在当前 surface 上」——多半被 replace 遮蔽，
    // 也可能被另一次压缩吃掉。独立错误码 + 最早失效 seq，让它一眼看出该重取候选，
    // 而不是去补 tool-call（surface 只承载消息层，补 tool-call 解决不了）。
    const earliest = Math.min(...missing);
    return refuse('SPAN_SHADOWED', `候选引用的 ${missing.length} 个节点已不在当前面上（最早 seq ${earliest}）`, 'refresh-candidates', 'shadowed', {
      snapshotId: candidate.snapshotId,
      missing,
      earliest,
      hint: '这些 seq 被 replace 遮蔽或被另一次压缩吃掉了；重新跑 candidates 取新候选。补 tool-call 解决不了它——surface 只承载消息层。',
    });
  }

  // 2. The chosen seqs must be exactly a CONTIGUOUS slice, item by item.
  //    Checking only the two endpoints would accept a candidate whose middle
  //    was rewritten — the design calls this out explicitly (§6.1 step 4:
  //    "sourceSeqs 与切片逐项相等. 不能只检查端点还在历史日志里").
  //
  //    Contiguity is defined by the SURFACE slice, never by seq arithmetic: a
  //    surface that has survived replaces has holes in its seq numbers by
  //    construction, so `seq + 1` is not the test and never was.
  const startIndex = nodes.indexOf(candidate.sourceSeqs[0] as number);
  const slice = nodes.slice(startIndex, startIndex + candidate.sourceSeqs.length);
  if (slice.length !== candidate.sourceSeqs.length || slice.some((seq, i) => seq !== candidate.sourceSeqs[i])) {
    return refuse('INVALID_SPAN', 'the candidate is not a contiguous slice of the current surface', 'refresh-candidates', 'not-contiguous', {
      snapshotId: candidate.snapshotId,
      chosen: candidate.sourceSeqs,
      actual: slice,
      hint: '候选人选必须等于 surface 上从首到尾逐项的完整切片：中间每有一个未选中的节点（受保护节点、被遮蔽节点、被上一版合并跳过的一段）就会拒。不要手拼 seq，用 candidates 新签发的候选。',
    });
  }

  // 3. The system head is not shadowable, and discovering that from the engine
  //    costs an orphan summary. Refuse it here instead.
  const firstAllowed = firstShadowableIndex(session);
  if (startIndex < firstAllowed) {
    return refuse('PROTECTED_RANGE', 'the candidate shadows the system prompt head', 'narrow-range', 'system-head', {
      headSeq: nodes[0],
      firstAllowedIndex: firstAllowed,
      candidateStartIndex: startIndex,
    });
  }

  const start = slice[0] as number;
  const end = slice[slice.length - 1] as number;

  // 4. Tool pairing: the span must not cut through an unanswered tool call.
  //
  //    Measured 2026-10-20: the official guards fold the WHOLE surface from
  //    index 0 on every call, through a cache that assumes the surface only
  //    grows by appending. Compaction itself replaces the surface, and for a
  //    same-length reorder the cache is returned untouched — so the guards read
  //    stale positions and either throw or answer the opposite boolean. Field
  //    effect: one defective historical surface vetoed every candidate forever.
  //
  //    Balance is a property of a CUT, and a cut only depends on the calls and
  //    results crossing it. `pairingForRange` folds just the candidate range
  //    and its two edges, reading events directly, so a defect elsewhere on the
  //    surface cannot veto an unrelated span.
  const pairing = pairingForRange(session, nodes, slice);

  if (pairing.fault !== undefined) {
    // Two causes, two messages — the 0.0.5 lesson: collapsing them into one
    // sentence sent a debugger chasing a phantom "engine dropped tool-call" bug.
    //   (a) the seq is not on the surface at all → the span was chosen against a
    //       different surface; refreshing candidates is the honest advice.
    //   (b) the seq IS on the surface but the log cannot resolve it → the
    //       surface and the log disagree, which no retry of this candidate fixes.
    // The diagnostic goes INTO `message`: the kernel renders `message` only, so
    // a field carried on the error object would never reach the model.
    const faultSeq = pairing.fault.seq;
    const onSurface = nodes.includes(faultSeq);
    const message = onSurface
      ? `tool pairing could not be evaluated at this cut: ${describeFault(pairing.fault)}`
      : `tool pairing could not be evaluated: seq ${faultSeq} is not on the current surface`;
    return refuse('STALE_SNAPSHOT', message, 'refresh-candidates', onSurface ? 'corrupt-surface' : 'off-surface', {
      start,
      end,
      fault: pairing.fault,
      hint: onSurface
        ? 'surface 与日志对不上，反复重试同一候选不会通过；先取一次 candidates 刷新视图，仍不行就在 UI 里重启会话。'
        : '候选是在另一版 surface 上选的；重新取一次 candidates，别沿用旧 sourceSeqs。反复重试同一候选不会通过。',
    });
  }

  if (!pairing.before || !pairing.after) {
    const where = !pairing.before
      ? `an unanswered tool call crosses the cut before seq ${start}`
      : `an unanswered tool call crosses the cut after seq ${end}`;
    return refuse(
      'INVALID_SPAN',
      `the span would split a tool call from its result: ${where}`,
      'refresh-candidates',
      pairing.after ? 'opens-mid-exchange' : 'split-tool-pair',
      {
        start,
        end,
        balancedBefore: pairing.before,
        balancedAfter: pairing.after,
        openInsideRange: pairing.openInsideRange,
      },
    );
  }

  // A range that leaves calls open inside it is not "balanced" in the kernel's
  // sense even when both edges look clean: shadowing it would orphan the
  // results that arrive later. Refuse explicitly instead of letting the engine
  // discover it after the summary is durable.
  if (pairing.openInsideRange !== 0) {
    return refuse(
      'INVALID_SPAN',
      `the span leaves ${pairing.openInsideRange} tool call(s) unanswered inside it; their results would be orphaned`,
      'narrow-range',
      'unpairable',
      { start, end, openInsideRange: pairing.openInsideRange },
    );
  }

  return {
    ok: true,
    span: {
      candidateId: candidate.candidateId,
      snapshotId: candidate.snapshotId,
      start,
      end,
      sourceSeqs: [...candidate.sourceSeqs],
      firstAllowedIndex: firstAllowed,
    },
  };
}

/**
 * Validate a candidate against the live surface and return the span to commit.
 *
 * A thin throwing shell over {@link admitVerdict}: the judgement is shared with
 * the listing, the refusal is not. Cancellation is checked FIRST so an aborted
 * request writes nothing — the engine will not do this for us on the
 * current-turn path, and by the time it could, the log has changed.
 *
 * @throws {ForgeContextError} always before any durable write.
 */
export function admitCandidate(session: Session, candidate: CandidateSpan, signal?: AbortSignal): AdmittedSpan {
  signal?.throwIfAborted();
  const verdict = admitVerdict(session, candidate);
  if (!verdict.ok) {
    throw new ForgeContextError(verdict.code, verdict.message,
      verdict.detail === undefined ? { nextAction: verdict.nextAction } : { nextAction: verdict.nextAction, detail: verdict.detail });
  }
  return verdict.span;
}
