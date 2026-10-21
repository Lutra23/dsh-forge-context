/**
 * CC07: the host-side panel service — the session-scoped view the embedded
 * construction panel talks to through `context.*` actions.
 *
 * Division of labour (§3, §7.3, §11):
 *
 *   * The PANEL shows, pins, and requests; it never compacts. `compact` is
 *     deliberately absent from this surface: the model-side tool owns it,
 *     and the panel's "请求整理" is an explicit, user-initiated model task
 *     (§8), queued here so a busy agent is not interrupted mid-flight and a
 *     queued request can still be cancelled before it is ever sent (§11 取消).
 *   * The DAEMON never sees this: the Session lives in the host process, and
 *     `context-panel.cjs` (dsh-project-forge) resolves the live session and
 *     calls into THIS module. Pin updates use compatible todo/write metadata in the session log —
 *     every method is read-only except pins and the summary-request queue.
 *   * READING ORIGINALS NEVER CALLS A MODEL (§11: 看原文默认仅供人阅读).
 *     `read` returns plain paged text; there is no provider, no model field,
 *     and no path from this surface to one — A25's structural guarantee.
 *
 * State is per host process, keyed by sessionId: pins (PinStore), the
 * NO_GAIN memory, and the pending summary requests. A25's cross-session
 * identity: two sessions never share any of it, and every response carries
 * the session's own snapshot identity so a stale tab is detectable.
 */

import type { Session } from '@deepseek-ai/dsh-session';

/**
 * 0.0.7 边际收益刹车（marginal-gain-low）：未达标（> targetHigh）但已在安全带
 * （< targetHigh × MARGINAL_BAND）内、且剩余最佳候选的预估收益比低于阈值时，
 * recommendation 提前收刀——advisory 不锁 compact，只撤『继续压』的推荐信号。
 * 动机：为凑最后几十 K 去翻高信息密度前缀，KV Cache 代价超过收益。
 */
const MARGINAL_BAND = 1.3;
const MARGINAL_MIN_RATIO = 0.35;
import { buildBlockIndex } from './history/blocks.js';
import type { BlockIndex } from './history/blocks.js';
import { searchSession } from './history/search.js';
import type { SearchPage } from './history/search.js';
import { readAll, readPage } from './history/read.js';
import { readUserMessages } from './history/users.js';
import type { UserMessageList, UserMessageOptions } from './history/users.js';
import type { ReadCursor, ReadPage as PageResult, ReadRequest } from './history/read.js';
import { listCandidates, statusReport } from './tools.js';
import type { StatusReport, SpanCandidate, CandidateList } from './tools.js';
import { createPinStore, createNoGainMemory } from './tools.js';
import type { PinStore, NoGainMemory } from './tools.js';
import { readContextSnapshot } from './state/snapshot.js';
import type { Field } from './state/snapshot.js';
import { computeSnapshotId } from './tools.js';
import { capacityVerdict } from './flow-guard.js';
import type { FlowVerdict } from './flow-guard.js';
import { readPressure } from './pressure.js';
import type { PressureReading } from './tools.js';
import { AutoTidy } from './auto-tidy.js';
import { workBudget } from './pressure.js';

/** One queued "request summary" — explicit, cancellable until delivered (§11). */
export interface SummaryRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly createdAt: string;
  /** Delivered to the agent's queue; still cancellable while `deliveredAt` is null. */
  deliveredAt: string | null;
}

/** How the host supplies the live pressure numbers (CC08 wires the meter). */
export type PressureSource = (session: Session) => {
  requestTokens: number | null;
  windowTokens: number | null;
  source: string;
};

export interface PanelHandle {
  readonly sessionId: string;
  status(): StatusReport & { verdict: FlowVerdict };
  candidates(limit?: number): CandidateList & { pinnedSeqs: readonly number[] };
  blocks(): { snapshotId: string; blocks: { blockId: string; kind: string; chars: number; onSurface: boolean; shadowedBy: number | null }[] };
  search(query: string, limit?: number, options?: {offset?: number; seqs?: readonly number[]; onSurface?: boolean}): SearchPage;
  /**
   * The session's real user messages (`source.kind === 'user'`), enumerated
   * directly — the listing a summary is written from and a person is answered
   * with. Same criterion as the protection boundary; no model is involved.
   */
  userMessages(options?: UserMessageOptions): UserMessageList;
  read(blockId: string, cursor?: ReadCursor | null, budgetTokens?: number): PageResult;
  /** Whole-block plain text, for a human reading originals (§11). */
  readBlockFull(blockId: string): ReturnType<typeof readAll>;
  pin(seq: number, purpose: string, expectedRevision?: number): ReturnType<PinStore['pin']> & { pinnedSeqs: readonly number[] };
  unpin(seq: number, expectedRevision?: number): ReturnType<PinStore['unpin']> & { pinnedSeqs: readonly number[] };
  /**
   * WP5 逃生口：人工解除维护闸门，并留下审计条目。
   *
   * 闸门落下后，写入与 shell 全被挡住——包括「想解锁」这个动作本身。
   * 这条通道就是为那一刻准备的：它不受 blocksEngineering() 约束。
   */
  forceUnlock(reason: string): { readonly ok: true; readonly audit: string };
}

/**
 * The per-process panel service. Instantiate once per host; the class exists
 * so tests can build isolated instances (A25: cross-session isolation).
 */
export class ForgeContextPanelService {
  private readonly tidies = new Map<string, AutoTidy>();
  automaticOf(sessionId: string): AutoTidy {
    let tidy = this.tidies.get(sessionId);
    if (!tidy) { tidy = new AutoTidy(); this.tidies.set(sessionId, tidy); }
    return tidy;
  }
  private readonly pinStores = new Map<string, PinStore>();
  private readonly noGains = new Map<string, NoGainMemory>();
  private readonly requests = new Map<string, SummaryRequest>();
  private readonly pressureReadings = new WeakMap<Session, Field<PressureReading>>();
  setPressure(session: Session, reading: Field<PressureReading>, observe = true): void {
    this.pressureReadings.set(session, reading);
    if (observe) this.automaticOf(session.id).observe(reading);
  }
  constructor(private readonly pressureSource?: PressureSource) {}

  /** All read-only + pin actions for one live session. */
  handle(session: Session): PanelHandle {
    const sessionId = session.id;
    const saved = session.snapshotEvents().findLast(e => e.type === 'todo/write' && (e.data as any).forgeContextPins)?.data as any;
    if (saved?.forgeContextPins) {
      const store = createPinStore(); store.restore(saved.forgeContextPins); this.pinStores.set(sessionId, store);
    }
    const persist = (result: ReturnType<PinStore['pin']>) => {
      const previous = session.snapshotEvents().findLast(e => e.type === 'todo/write')?.data as any;
      const {forgeEvent: _event, ...data} = previous ?? {todos: []};
      session.append('todo/write', {...data, forgeContextPins: result});
    };
    const assertIdleCompaction = () => {
      const lifecycle = session.snapshotEvents().findLast(e => e.type === 'compaction/start' || e.type === 'compaction/end');
      if (lifecycle?.type === 'compaction/start') throw new Error('压缩事务进行中，请在收到回执后再调整固定内容');
    };
    const pins = () => this.pinStores.get(sessionId) ?? createPinStore();
    const pinsView = () => {
      const store = this.pinStores.get(sessionId);
      return store === undefined ? [] : [...store.seqs()];
    };

    return {
      sessionId,
      status: () => {
        const source = this.pressureSource;
        const pinStore = this.pinStores.get(sessionId);
        const measured = this.pressureReadings.get(session);
        const pins = pinsView();
        const listed = listCandidates(session, {pinnedSeqs: pins, limit: 8});
        // WP5: 「安全候选」= 通过了签发期配对预检的那些。有候选但全不可提交，
        // 和没有候选一样是死路，所以这里数的是 submittable 而非 candidates.length。
        const safeCandidateCount = listed.candidates.filter((c) => c.submittable).length;
        // WP11: 只统计「可提交」那些的可裁体积——不可提交的候选压不了，
        // 把它们算进「先压它几乎不丢信息」里等于给了一个做不到的建议。
        const prunableInTargets = listed.candidates
          .filter((c) => c.submittable)
          .reduce((n, c) => n + c.prunableTokens, 0);
        const base = statusReport(session, {
          pinnedSeqs: pins,
          ...(pinStore === undefined ? {} : { pinPurposes: pinStore.purposes() }),
          ...(measured ? { pressure: () => measured } : source === undefined ? {} : { pressure: () => readPressure({ ...source(session), routeKey: null }) }),
          safeCandidateCount,
          prunableInTargets,
        });
        const pressure = base.pressure.state === 'unavailable' && source === undefined && !measured
          ? { state: 'unavailable' as const, reason: '压力计量未接线（宿主适配在 CC08 提供）' }
          : base.pressure;
        const budget=pressure.state==='known'?workBudget(pressure.value):null;
        const tidy=this.automaticOf(session.id).view(),tokens=pressure.state==='known'?pressure.value.requestTokens:null;
        const deferred=tidy.phase==='deferred'&&tidy.deferral!==null&&Date.now()<tidy.deferral.expiresAt&&!!budget&&tokens!==null&&tokens<budget.preferTidy;
        const eligible=!!budget&&tokens!==null&&tokens>=budget.autoTidy&&tokens<budget.stop&&tidy.phase!=='paused'&&!deferred;
        const first=listed.candidates[0];
        const marginalRatio=first&&first.estimatedTokens>0?Math.max(0,first.estimatedTokens-first.summaryBudgetTokens)/first.estimatedTokens:null;
        const marginal=!!budget&&tokens!==null&&marginalRatio!==null&&tokens>=budget.targetHigh&&tokens<budget.targetHigh*MARGINAL_BAND&&marginalRatio<MARGINAL_MIN_RATIO;
        const expectedSaving=listed.candidates.reduce((n,c)=>n+Math.max(0,c.estimatedTokens-c.summaryBudgetTokens),0);
        return { ...base, pressure, verdict: capacityVerdict(pressure),
          workBudget: budget,
          budgetAnalysis:{...listed.inventory,requestTokens:tokens,targetHigh:budget?.targetHigh??null,
            batchSize:listed.candidates.length,estimatedBatchSavingTokens:expectedSaving,
            estimatedRequestAfterBatch:tokens===null?null:Math.max(0,tokens-expectedSaving),
            feasibility:'estimate-only',
            advice:listed.inventory.totalCandidates===0?'没有可用候选；停止反复整理，检查保护内容。':'先提交高收益候选批次，宿主逐段复测，达标即停；估算下限不能代替实测或质量检查。',
            estimateNote:'批次收益使用正文估算和摘要建议预算；请求含工具/媒体等额外开销，估算可高可低。完整约束可能使摘要超出建议预算。'},
          automatic: {...tidy,counterScope:'仅本轮自动/面板维护；直接 compact 不计入此计数'},
          recommendation:{eligibleAtNextSafeStep:eligible&&!marginal,advisoryOnly:true,
            reason:!budget||tokens===null?'计量不可用':tidy.phase==='paused'?'整理已暂停':deferred?tidy.reason:marginal?`marginal-gain-low：已处安全带（${tokens} < 及格线 ${budget.targetHigh}×${MARGINAL_BAND}），剩余最佳候选预期收益比 ${Math.round((marginalRatio??0)*100)}% 低于 ${Math.round(MARGINAL_MIN_RATIO*100)}%，继续压高密度前缀的缓存代价超过收益，建议到此为止`:tokens<budget.autoTidy?`当前 ${tokens} tokens，未达到 ${budget.autoTidy} 自动阈值`:tokens>=budget.stop?'达到工作上限，不自动续跑':'已达到阈值，将在任务安全步骤评估',
            candidate:first?{candidateId:first.candidateId,estimatedSpanTokens:first.estimatedTokens,summaryTargetTokens:first.summaryBudgetTokens,estimatedReclaimedTokens:Math.max(0,first.estimatedTokens-first.summaryBudgetTokens)}:null,
            strategy:'按预计正文体积降序推荐；Agent 核对原文和保护后选择。估计收益不是质量评分，也不是已执行承诺。'} };
      },
      candidates: (limit?: number) => ({
        ...listCandidates(session, { pinnedSeqs: pinsView(), ...(limit === undefined ? {} : { limit }) }),
        pinnedSeqs: pinsView(),
      }),
      blocks: () => {
        const index: BlockIndex = buildBlockIndex(session);
        return {
          snapshotId: computeSnapshotId(readContextSnapshot(session)),
          blocks: index.blocks.map((block) => ({
            blockId: block.blockId,
            seq: block.seq,
            kind: block.kind,
            chars: block.chars,
            onSurface: block.onSurface,
            shadowedBy: block.shadowedBy,
          })),
        };
      },
      search: (query: string, limit?: number, options = {}) => searchSession(buildBlockIndex(session), query, { ...options, ...(limit === undefined ? {} : { limit }) }),
      userMessages: (options: UserMessageOptions = {}) => readUserMessages(session, options),
      read: (blockId: string, cursor, budgetTokens?: number) => {
        const index = buildBlockIndex(session);
        // Read-only for humans by design: no provider, no model, no summary
        // generation — the response is paged plain text or nothing (A25).
        const request: ReadRequest = cursor === undefined || cursor === null
          ? { blockId, ...(budgetTokens === undefined ? {} : { maxTokens: budgetTokens }) }
          : { cursor, ...(budgetTokens === undefined ? {} : { maxTokens: budgetTokens }) };
        return readPage(index, request);
      },
      readBlockFull: (blockId: string) => readAll(buildBlockIndex(session), blockId),
      pin: (seq: number, purpose: string, expectedRevision?: number) => {
        assertIdleCompaction();
        if (!Number.isInteger(seq) || !session.surface.nodes.includes(seq)) throw new Error('只能固定当前可见的消息节点');
        if (!purpose.trim() || purpose.length > 1000) throw new Error('固定原因须为 1–1000 字符');
        const store = pins();
        const result = store.pin(seq, purpose, expectedRevision);
        persist(result);
        this.pinStores.set(sessionId, store);
        return { ...result, pinnedSeqs: [...store.seqs()] };
      },
      unpin: (seq: number, expectedRevision?: number) => {
        assertIdleCompaction();
        const store = pins();
        const result = store.unpin(seq, expectedRevision);
        persist(result);
        this.pinStores.set(sessionId, store);
        return { ...result, pinnedSeqs: [...store.seqs()] };
      },
      // WP5: 故意不调 assertIdleCompaction —— 压缩进行中恰恰是最可能需要解锁的时刻，
      // 在这里加一道「先停下来」的检查，就等于把逃生口也锁上了。
      forceUnlock: (reason: string) => this.automaticOf(sessionId).forceUnlock(reason),
    };
  }

  /** Queue an explicit user-initiated summary request (§11 请求整理). */
  requestSummary(sessionId: string): SummaryRequest {
    for (const request of this.requests.values()) {
      if (request.sessionId === sessionId && request.deliveredAt === null) return request;
    }
    const request: SummaryRequest = {
      requestId: `sr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      sessionId,
      createdAt: new Date().toISOString(),
      deliveredAt: null,
    };
    this.requests.set(request.requestId, request);
    return request;
  }

  /** Deliver marks the request as sent; returns null when unknown or gone. */
  deliverSummary(requestId: string): SummaryRequest | null {
    const request = this.requests.get(requestId);
    if (request === undefined) return null;
    request.deliveredAt = new Date().toISOString();
    this.requests.delete(requestId);
    return request;
  }

  /** Cancel an undelivered request (§11 取消). Returns false when not cancellable. */
  cancelSummary(requestId: string, sessionId: string): boolean {
    const request = this.requests.get(requestId);
    if (request === undefined || request.deliveredAt !== null || request.sessionId !== sessionId) return false;
    this.requests.delete(requestId);
    return true;
  }

  pendingSummaries(sessionId: string): readonly SummaryRequest[] {
    return [...this.requests.values()].filter((request) => request.sessionId === sessionId && request.deliveredAt === null);
  }

  /** The NO_GAIN memory for a session (shared with the compact tool via deps). */
  noGainOf(sessionId: string): NoGainMemory {
    const memory = this.noGains.get(sessionId);
    if (memory !== undefined) return memory;
    const fresh = createNoGainMemory();
    this.noGains.set(sessionId, fresh);
    return fresh;
  }

  /** The pin seqs a compact must respect (same store the panel mutates). */
  pinnedSeqsOf(sessionId: string): readonly number[] {
    const store = this.pinStores.get(sessionId);
    return store === undefined ? [] : [...store.seqs()];
  }
}

export function createPanelService(pressureSource?: PressureSource): ForgeContextPanelService {
  return new ForgeContextPanelService(pressureSource);
}

/**
 * The one service per host process: the panel dispatcher (context-panel.cjs)
 * and the model-side tools (host-tools) share it, so pins and NO_GAIN
 * verdicts are the same facts no matter which surface acted.
 */
let shared: ForgeContextPanelService | null = null;

export function getSharedPanelService(pressureSource?: PressureSource): ForgeContextPanelService {
  if (shared === null) shared = createPanelService(pressureSource);
  return shared;
}
