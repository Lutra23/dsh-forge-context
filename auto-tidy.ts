import type { Field } from './state/snapshot.js';
import type { PressureReading } from './pressure.js';
import { forgeCommandOf } from './forge-surface.js';
import { reachedTargetHigh, workBudget } from './pressure.js';

export const TIDY_LIMITS = { maxSteps: 48, maxIdleSteps: 12, maxFailures: 3, maxMs: 600_000, maxContinuations: 8, maxConsecutiveRefusals: 4 } as const;
export const TIDY_GRACE = { maxSteps: 3, maxMs: 120_000 } as const;
export interface TidyFailure { at: number; step: string; reason: string; code?: string; tool?: string; action?: string; refundedMs?: number }
export interface TidyDeferral { startedAt: number; expiresAt: number; steps: number; maxSteps: number }
export interface TidyState {
  phase: 'idle' | 'deferred' | 'active' | 'completed' | 'paused';
  generation: number;
  reason: string;
  steps: number;
  idleSteps: number;
  failures: number;
  commits: number;
  reclaimedTokens: number;
  continuations: number;
  startedAt: number;
  route: string;
  manual: boolean;
  failureHistory: TidyFailure[];
  deferral: TidyDeferral | null;
  /** C6: zero-write refusals, kept apart from real failures. */
  refusals: number;
  /** P1: consecutive refusals of the same code; a long streak means retrying is futile. */
  consecutiveRefusals: number;
  refusalHistory: TidyFailure[];
  /** C6: wall-clock milliseconds returned by refundZeroWrite. */
  refundedMs: number;
  /**
   * WP5: 人工强制解除闸门。
   *
   * 一旦置位，blocksEngineering() 立即返回 false，直到会话结束或再次落闸。
   * 存在的理由：候选池里全是坏切点时，自动整理永远失败，而失败不解闸门——
   * 没有这一位，会话就锁死在「必须先整理」和「整理不可能成功」之间。
   */
  forcedUnlock: boolean;
  /** WP5: 谁解的、为什么解。审计用；空字符串表示没解过。 */
  forcedUnlockReason: string;
  /** WP5: 解除时刻（ISO），用于事后对照日志。 */
  forcedUnlockAt: string;
}

/**
 * C6: error codes that provably wrote nothing.
 *
 * These are the validator doing its job. They must never be charged to the
 * maintenance failure budget, or a strict validator becomes a way to end the
 * run: measured 2026-10-08, generation 1 spent its entire 10-minute window on
 * 2 rejections and 1 commit.
 */
export const ZERO_WRITE_REFUSALS = new Set([
  'INVALID_SUMMARY', 'INVALID_SPAN', 'NO_GAIN', 'PROTECTED_RANGE', 'EVIDENCE_STALE',
  'SPAN_SHADOWED', 'STALE_SNAPSHOT',
]);
/** Code owns budgets. Text, a tool call, or an estimated gain is never completion evidence. */
const liveTidies = new Set<AutoTidy>();

/** True while ANY model-driven tidy is mid-write; T1 must yield to it. */
export function isModelCompactionActive(): boolean {
  for (const tidy of liveTidies) if (tidy.active()) return true;
  return false;
}

export class AutoTidy {
  private state: TidyState = { phase: 'idle', generation: 0, reason: '自动整理已就绪', steps: 0, idleSteps: 0, failures: 0,
    commits: 0, reclaimedTokens: 0, continuations: 0, startedAt: 0, route: '', manual: false, failureHistory: [], deferral: null,
    refusals: 0, refusalHistory: [], refundedMs: 0, consecutiveRefusals: 0,
    forcedUnlock: false, forcedUnlockReason: '', forcedUnlockAt: '' };
  private graceUsed = false;
  /** P1: code of the previous refusal, so a streak can be detected. Instance-scoped: two sessions must not share it. */
  private lastRefusalCode = '';
  private graceSteps = new Set<string>();
  private reading: Field<PressureReading> | undefined;
  private lastStep = '';
  private lastStop = '';
  private receipts = new Set<string>();
  private compactInFlight = false;
  beginCompact(): void { if (this.active()) this.compactInFlight = true; }
  endCompact(generation: number): void { if (generation === this.state.generation) this.compactInFlight = false; }
  private controller = new AbortController();
  signal(): AbortSignal { return this.controller.signal; }
  /** Tear down this tidy and unregister it from the global active-tidy set. */
  dispose(): void {
    this.controller.abort();
    this.state.phase = 'idle';
    this.state.deferral = null;
    this.compactInFlight = false;
    liveTidies.delete(this);
  }
  constructor(private readonly now: () => number = Date.now) { liveTidies.add(this); }
  view() { return { ...this.state, failureHistory: this.state.failureHistory.map(f => ({...f})),
    refusalHistory: this.state.refusalHistory.map(f => ({...f})),
    deferral: this.state.deferral ? {...this.state.deferral} : null,
    measuredRequestReductionTokens: this.state.reclaimedTokens,
    budget: { failuresCharged: this.state.failures, refusalsExempt: this.state.refusals,
      refundedMs: this.state.refundedMs,
      stepsTotal: this.state.steps, stepsCharged: Math.max(0, this.state.steps - this.state.refusals),
      note: 'failures 只统计可能已写入的失败；refusals 是零写校验拒绝，不扣失败预算。refundedMs 是退还的墙钟时间（只退时钟，不退 steps/failures——那两个计数退还会伪造未发生的工作）。stepsTotal 照实计数；步数/闲置上限门按 stepsCharged=steps-refusals 判断，零写拒绝不占真实工作的步数配额。' },
    metric: { source: 'host-request-delta', unit: 'tokens',
      note: '本轮已确认事务在同一路由下的宿主请求 beforeTokens - afterTokens 之和；reclaimedTokens 为兼容别名。正文估算与遮蔽节点体积不可相加。' } }; }
  active(): boolean { return this.state.phase === 'active'; }
  manualFinished(): void {
    this.controller.abort(); this.state.generation++; this.state.phase='idle';
    this.state.deferral=null; this.compactInFlight=false; this.state.reason='原生手动压缩已结束，下次步骤重新计量。';
  }
  pause(reason: string): void {
    this.controller.abort();
    if (this.state.phase !== 'paused' || this.state.reason !== reason) this.state.generation++;
    this.state.phase = 'paused'; this.state.reason = reason;
    this.state.deferral = null;
  }
  private checkBudget(): void {
    if (!this.active()) return;
    // N2: `steps`/`idleSteps` keep counting every attempt honestly — refunding
    // them would fabricate work — but the step/idle LIMITS gate on the charged
    // counts only. A zero-write refusal is the validator doing its job and
    // must not consume the real work's step quota (measured 2026-10-08:
    // generation 1 spent 2 of its 10 steps on refusals).
    const chargedSteps = Math.max(0, this.state.steps - this.state.refusals);
    const chargedIdle = Math.max(0, this.state.idleSteps - this.state.refusals);
    if (this.now() - this.state.startedAt >= TIDY_LIMITS.maxMs || chargedSteps >= TIDY_LIMITS.maxSteps ||
        chargedIdle >= TIDY_LIMITS.maxIdleSteps || this.state.failures >= TIDY_LIMITS.maxFailures)
      this.pause('整理达到时间、步骤或失败上限；请检查候选/回执后手动重试。');
  }
  observe(reading: Field<PressureReading>): void {
    this.reading = reading;
    if (reading.state !== 'known') { if (this.active() || this.state.phase === 'deferred') this.pause('压力计量不可用，整理暂停。'); return; }
    const value = reading.value;
    if (this.state.phase === 'deferred' && this.state.route !== (value.routeKey ?? value.source)) this.pause('模型路由已变化，请核对新预算后重新请求整理。');
    if (this.state.phase === 'deferred') this.start();
    if (!this.active() && value.requestTokens !== null && value.requestTokens <= workBudget(value).targetHigh) this.graceUsed = false;
    if (this.state.phase === 'idle' && value.requestTokens !== null && value.requestTokens > workBudget(value).targetHigh && this.state.reason === '当前已低于整理目标，无需再压缩。') {
      this.state.reason = '自动整理已就绪';
    }
    if (this.active() && value.requestTokens !== null && (value.requestTokens >= (value.effectiveBudgetTokens ?? workBudget(value).limit) || (!this.state.manual && value.requestTokens >= workBudget(value).stop)))
      this.pause('已达到上下文上限，停止自动整理；可检查本地面板后明确请求整理。');
    if (this.active() && this.state.route !== (value.routeKey ?? value.source)) this.pause('模型路由已变化，请核对新预算后重新请求整理。');
    this.checkBudget();
    // 停止判据认 targetHigh（及格线），不认 targetLow（目标线）。
    //
    // 闸门挡的是写入与 shell，不挡 compact。若这里要求压到 targetLow 才 completed，
    // 那么候选耗尽（剩下的都会切断工具调用）时会永远到不了目标线，phase 卡在 active，
    // 写入被永久锁死——前面刚撞过这场自锁。
    //
    // 到线即停是明确要求：达到 targetHigh 就 completed，不再号召下探。targetLow 只在
    // nextMove.optionalDeepTokens 里作「还能再省多少」的参考值，不驱动任何行动。
    if (this.active() && !this.compactInFlight && this.state.commits > 0 && value.requestTokens !== null && reachedTargetHigh(workBudget(value), value.requestTokens)) {
      this.graceUsed = false;
      this.state.phase = 'completed'; this.state.reason = '已确认压缩落盘且复测达到目标。'; this.state.generation++;
    }
  }
  start(manual = false, context?: { unfinishedTask: boolean; stepKey: string }): boolean {
    if (this.active()) return true;
    if (this.reading?.state !== 'known') return false;
    const value = this.reading.value, tokens = value.requestTokens, budget = workBudget(value);
    if (tokens === null || budget.limit <= 0) { this.pause('没有可靠的可用请求容量。'); return false; }
    if (!manual && this.state.phase === 'paused') return false;
    if (!manual && tokens < budget.autoTidy) {
      if (this.state.phase === 'deferred') { this.state.phase = 'idle'; this.state.deferral = null; this.state.reason = '压力已低于整理阈值。'; }
      return false;
    }
    if (manual && tokens <= budget.targetHigh) {
      this.state.phase = 'idle'; this.state.deferral = null; this.graceUsed = false; this.state.generation++; this.state.reason = '当前已低于整理目标，无需再压缩。'; return false;
    }
    if (tokens >= (value.effectiveBudgetTokens ?? budget.limit)) { this.pause('已达到模型可用输入容量；请通过本地面板检查，减少输入或切换更大窗口后请求整理。'); return false; }
    if (!manual && tokens >= budget.stop) { this.pause('达到工作上限，停止自主续跑；可从面板明确请求整理。'); return false; }
    // 工蜂自动水位只提醒，回合闭合仍由宿主 T1 尾切；显式维护与容量保护照旧。
    if (!manual && value.profile === 'swarm') {
      this.state.phase = 'idle'; this.state.deferral = null;
      this.state.reason = '子代理高水位仅提醒，可继续当前施工；回合闭合由宿主自动尾切，也可主动整理。';
      return false;
    }
    if (!manual && tokens < budget.preferTidy) {
      if (this.state.phase !== 'deferred' && !this.graceUsed && context?.unfinishedTask && context.stepKey) {
        this.graceUsed = true; this.graceSteps.clear();
        this.state.phase = 'deferred'; this.state.route = value.routeKey ?? value.source;
        this.state.deferral = { startedAt: this.now(), expiresAt: this.now() + TIDY_GRACE.maxMs, steps: 0, maxSteps: TIDY_GRACE.maxSteps };
      }
      const grace = this.state.deferral;
      if (this.state.phase === 'deferred' && grace && this.now() < grace.expiresAt && context?.unfinishedTask !== false) {
        if (context?.stepKey && !this.graceSteps.has(context.stepKey)) {
          if (grace.steps < TIDY_GRACE.maxSteps) { this.graceSteps.add(context.stepKey); grace.steps++; }
          else grace.expiresAt = this.now();
        }
        if (this.now() < grace.expiresAt) {
          this.state.reason = `当前任务尚在进行：完成当前收尾动作后立即整理。最多 ${TIDY_GRACE.maxSteps} 步 / 2 分钟，已用 ${grace.steps} 步；达到 ${budget.preferTidy} tokens 不再延后。`;
          return false;
        }
      }
    }
    const reason = manual ? '用户请求整理' : tokens >= budget.preferTidy ? '达到必须整理阈值，不再延后。' : this.state.phase === 'deferred' ? '收尾缓冲结束，立即整理。' : '达到主动整理阈值';
    this.state = { phase: 'active', generation: this.state.generation + 1, reason,
      steps: 0, idleSteps: 0, failures: 0, commits: 0, reclaimedTokens: 0, continuations: 0,
      startedAt: this.now(), route: value.routeKey ?? value.source, manual, failureHistory: [], deferral: null,
      refusals: 0, refusalHistory: [], refundedMs: 0, consecutiveRefusals: 0,
      forcedUnlock: false, forcedUnlockReason: '', forcedUnlockAt: '' };
    this.controller = new AbortController();
    this.compactInFlight = false;
    this.lastStep = ''; this.lastStop = ''; this.receipts.clear(); return true;
  }
  step(key: string): void {
    this.checkBudget();
    if (!this.active() || key === this.lastStep) return;
    this.lastStep = key; this.state.steps++; this.state.idleSteps++; this.checkBudget();
  }
  failed(reason: string, detail: { code?: string; tool?: string; action?: string } = {}): void {
    if (!this.active()) return;
    // C6: a refusal that provably wrote nothing is a NORMAL outcome of a strict
    // validator, not a failure of the maintenance run. Counting it against
    // `failures` and the 10-minute window is what let generation 1 burn its
    // whole budget on 2 rejections and 1 commit. Zero-write refusals are
    // counted separately and, crucially, do not advance the failure budget.
    const code = detail.code ?? '';
    if (ZERO_WRITE_REFUSALS.has(code)) {
      this.state.refusals++;
      this.state.refusalHistory.push({ at: this.now(), step: this.lastStep, reason: reason.slice(0, 800), ...(code ? {code: code.slice(0, 100)} : {}) });
      if (this.state.refusalHistory.length > 8) this.state.refusalHistory.shift();
      this.state.reason = `校验拒绝（零写入，不计失败预算）：${reason}`;
      // P1: a refusal writes nothing, so it must not burn the failure budget —
      // but "costs nothing" is exactly why a caller can retry forever. Measured
      // in the field: one session resubmitted the same candidate nine times
      // across three generations, every attempt refused with INVALID_SPAN, and
      // the context grew a little on each round. Count consecutive refusals of
      // the same code and stop the run before that loop becomes expensive.
      this.state.consecutiveRefusals = (this.lastRefusalCode === code ? this.state.consecutiveRefusals : 0) + 1;
      this.lastRefusalCode = code;
      if (this.state.consecutiveRefusals >= TIDY_LIMITS.maxConsecutiveRefusals) {
        this.pause(`同一类校验连续拒绝 ${this.state.consecutiveRefusals} 次（${code}）：最后一条 ${reason.slice(0, 200)}。停止自动整理——请改用新签发的候选，若仍失败则重启会话后重新整理；重复提交同一候选不会通过。`);
      }
      return;
    }
    this.lastRefusalCode = '';
    this.state.failureHistory.push({ at: this.now(), step: this.lastStep, reason: reason.slice(0, 800),
      ...(detail.code ? {code: detail.code.slice(0, 100)} : {}), ...(detail.tool ? {tool: detail.tool.slice(0, 100)} : {}),
      ...(detail.action ? {action: detail.action.slice(0, 100)} : {}) });
    if (this.state.failureHistory.length > 8) this.state.failureHistory.shift();
    this.state.failures++; this.state.reason = reason; this.checkBudget();
  }
  /**
   * WP4: a tool whose call the maintenance gate itself blocked.
   *
   * This is the gate doing its job, not the run failing: nothing was written and
   * the tidy is still healthy. It gets its own entry so it neither charges the
   * failure budget nor feeds the consecutive-refusal breaker — otherwise a run
   * that blocks four writes would trip the breaker with its own gate.
   */
  gateRefused(reason: string, detail: { tool?: string; action?: string } = {}): void {
    if (!this.active()) return;
    this.state.refusals++;
    this.state.refusalHistory.push({ at: this.now(), step: this.lastStep, reason: reason.slice(0, 800),
      code: 'CONTEXT_MAINTENANCE', ...(detail.tool ? { tool: detail.tool.slice(0, 100) } : {}),
      ...(detail.action ? { action: detail.action.slice(0, 100) } : {}) });
    if (this.state.refusalHistory.length > 8) this.state.refusalHistory.shift();
    this.state.reason = `闸门拒绝（零写入，不占失败预算）：${reason}`;
  }
  /**
   * C6: give back the time a zero-write refusal consumed.
   *
   * The budget is wall-clock, so only the clock can be refunded honestly —
   * `steps` and `failures` are separate counters and refunding them would
   * fabricate work that did not happen. Shifting `startedAt` forward by the
   * measured duration restores exactly the window that the refusal ate.
   *
   * @param startedAt - when the refused attempt began, from the caller's clock.
   * @param endedAt - when it settled; defaults to now.
   * @returns milliseconds actually refunded (0 when not active or not a refund).
   */
  refundZeroWrite(startedAt: number, endedAt: number = this.now()): number {
    if (!this.active()) return 0;
    if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt)) return 0;
    const elapsed = endedAt - startedAt;
    if (elapsed <= 0) return 0;
    // Never refund past the generation's own start, and never a negative window.
    const earliest = this.state.startedAt;
    const refund = Math.min(elapsed, Math.max(0, this.now() - earliest));
    this.state.startedAt += refund;
    this.state.refundedMs += refund;
    return refund;
  }
  candidates(count: number): void { if (this.active() && count === 0) this.pause('没有安全候选；保护内容保持原样，请检查任务边界或固定内容。'); }
  committed(receipt: { status: string; durability: string; operationId: string }, before: number | null, after: number | null, generation: number): void {
    if (!this.active() || generation !== this.state.generation) return;
    this.endCompact(generation);
    if (receipt.status !== 'committed' || receipt.durability !== 'confirmed') { this.pause('压缩回执尚未确认落盘，请先核对日志。'); return; }
    if (this.receipts.has(receipt.operationId)) return;
    this.receipts.add(receipt.operationId);
    // A confirmed commit breaks the refusal streak. Leaving these counters
    // intact lets old refusals combine with one new refusal after a successful
    // receipt and trip the four-in-a-row circuit breaker early.
    this.state.consecutiveRefusals = 0;
    this.lastRefusalCode = '';
    if (before === null || after === null || !Number.isFinite(before) || !Number.isFinite(after) || before < 0 || after < 0 || after >= before) { this.failed('回执已确认，但复测不可比或没有下降；不能判定整理取得进展。', {code:'NO_MEASURED_GAIN'}); return; }
    this.state.commits++; this.state.reclaimedTokens += before - after; this.state.idleSteps = 0;
    this.state.reason = '压缩已确认，继续复测目标与剩余安全候选。';
  }
  continuation(key: string): boolean {
    this.checkBudget(); if (!this.active() || key === this.lastStop) return false;
    if (this.state.continuations >= TIDY_LIMITS.maxContinuations) { this.pause('整理续步达到上限，请检查后手动重试。'); return false; }
    this.lastStop = key; this.state.continuations++; return true;
  }
  blocksEngineering(): boolean {
    this.checkBudget();
    // WP5: 人工强制解除优先于一切自动判定。没有这一条，闸门落下后连「解除它」
    // 这个动作都要先过闸门，等于把钥匙锁在了门里（2026-10-13 那次植物人死锁）。
    if (this.state.forcedUnlock) return false;
    if (this.state.phase === 'deferred') { this.start(); if (this.state.phase === 'deferred') return false; }
    const high = this.reading?.state === 'known' && this.reading.value.profile !== 'swarm'
      && (this.reading.value.requestTokens ?? 0) >= workBudget(this.reading.value).autoTidy;
    return this.active() || this.state.phase === 'paused' || !!high;
  }
  /**
   * WP5 逃生口：人工解除闸门，并留下可追溯的审计条目。
   *
   * 这不是「关掉保护」——统计照旧、压力照旧，只是把「必须先整理才能干活」
   * 这条硬约束降级为提醒。用它的时候通常已经确认：候选池里没有安全切点、
   * 而工作又不能停。
   *
   * @param reason 谁解的、为什么解；写进审计，事后能复盘是谁放行的。
   */
  forceUnlock(reason: string): { readonly ok: true; readonly audit: string } {
    const trimmed = reason.trim();
    if (trimmed.length === 0) throw new Error('forceUnlock 必须写明放行理由（谁解的、为什么），否则审计等于没有。');
    this.state.forcedUnlock = true;
    this.state.forcedUnlockReason = trimmed;
    this.state.forcedUnlockAt = new Date().toISOString();
    return { ok: true, audit: `闸门已强制解除：${trimmed}（${this.state.forcedUnlockAt}）` };
  }
  allowsTool(name: string, args: Record<string, unknown> = {}): boolean {
    if (!this.blocksEngineering()) return true;
    if (name === 'forge_context') {
      const action = String(args.action);
      // WP4 deadlock: `blocksEngineering()` is also true when pressure alone is
      // high while the tidy is still `idle` (active() === false). Gating compact
      // on active() made the only exit unreachable. A paused tidy is the one
      // deliberate non-submittable state (the panel must resume it first).
      if (action === 'compact' || action === 'compact_batch') return this.state.phase !== 'paused';
      return ['status', 'candidates', 'read', 'search', 'blocks', 'user_messages', 'preview', 'evidence', 'receipt', 'pin'].includes(action);
    }
    if (name === 'forge_blueprint') return ['outline', 'read', 'versions'].includes(String(args.action));
    if (name === 'project_forge' || name === 'forge_read' || name === 'forge_query') return ['listworkspaces','listprojects','getproject','searchprojects','readcode','outline','findsymbol','references','trace','searchhistory','getnodediff','forgequery'].includes(forgeCommandOf(name, args).toLowerCase());
    if (['dailynote_read', 'lightmemo', 'code_searcher', 'everything_search', 'ctx_meter', 'skill'].includes(name)) return true;
    if (name === 'universal_read') return args.mode === undefined || args.mode === 'read';
    if (name === 'emoji') return ['list', 'search', 'packs', 'send', 'random'].includes(String(args.command));
    return name === 'forge_panel' && ['open', 'status', 'cancel'].includes(String(args.action));
  }
}
