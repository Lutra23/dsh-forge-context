/** Work budget is independent of advertised model window; unknown capacity stays unknown. */
import type { Field } from './state/snapshot.js';
import { known, unavailable } from './state/snapshot.js';
export interface PressureReading {
  readonly profile?: 'swarm'; readonly routeKey?: string | null;
  readonly source: string; readonly windowTokens: number | null;
  readonly requestTokens: number | null; readonly measuredAt: string;
  readonly effectiveBudgetTokens?: number;
}

/**
 * 工作预算上限，单位 tokens。
 *
 * 这里曾经写死 500_000 并拿它当分母，再用 0.5/0.7/0.8/1.0 这些「双倍比例」去凑
 * 250K/350K/400K/500K。绝对值碰巧对，机制是错的：分母不是窗口，改任何一个比例
 * 都会立刻歪掉，而且 1M 窗口下 0.7 只到 35% 这件事纯属巧合。
 *
 * 现在起，所有比例都以**模型窗口**为分母，说的就是人话里的百分比。
 */
export const DEFAULT_WORK_BUDGET_TOKENS = 1_000_000;
/** 窗口 30%（1M 窗口 = 300K）：开始提醒。 */
export const REMIND_RATIO = 0.3;
/** 窗口 35%（1M 窗口 = 350K）：自动整理线，闸门在此关闭。 */
export const AUTO_TIDY_RATIO = 0.35;
/** Only the host-identified swarm child uses these lower pressure thresholds. */
const SWARM_REMIND_RATIO = 0.15;
const SWARM_AUTO_TIDY_RATIO = 0.18;
/** 窗口 40%：必须整理。 */
export const PREFER_TIDY_RATIO = 0.4;
/** 工作上限：窗口 50%。再往上就该停手，而不是继续塞。 */
export const CAPACITY_RATIO = 0.5;
/**
 * 压缩目标线，同样是窗口比例。
 *
 * 1M 窗口下 targetHigh 0.2 = 200K，targetLow 0.15 = 150K。到 targetLow 的带宽
 * 刻意留宽：窄带会在闸门刚关闭时又立刻重开，每重开一次都要再走一遍候选筛选；
 * 一次压得深，比多次浅浅地压更省。
 */
export const TARGET_LOW_RATIO = 0.15;
export const TARGET_HIGH_RATIO = 0.2;
/**
 * 及格线附近的容差带，占 targetHigh 的比例。
 *
 * 实测 2026-10-20：会话停在 201,752 tokens，及格线 200,000——差 1,752，占 0.88%。
 * 严格 `<=` 判据下这仍是「未达标」，于是刚压完又被要求再压一轮，反复几轮后上下文
 * 反而更乱。几百 token 的差别对 1M 窗口没有实际意义，为它多跑一轮整理却是实打实
 * 的成本。所以宁可提前 2% 收手：到达容差带即视为达标，不再号召下探。
 */
export const TARGET_TOLERANCE_RATIO = 0.02;

/**
 * 是否已达到及格线——「达标」的唯一定义。
 *
 * auto-tidy 的周期完成判据与 status 的 needTokens 都调它。两处各写一个比较式的
 * 时代价已经量过：一个说「还差 1752，继续压」，另一个说「可以结束了」。
 */
export function reachedTargetHigh(budget: { readonly targetHigh: number }, tokens: number | null): boolean {
  if (tokens === null || !Number.isFinite(tokens)) return false;
  return tokens <= budget.targetHigh * (1 + TARGET_TOLERANCE_RATIO);
}

/** 比例的分母：模型窗口。窗口未知时才退回容量估算，并受 DEFAULT_WORK_BUDGET_TOKENS 封顶。 */
function budgetBasis(reading: PressureReading): number {
  const window = reading.windowTokens;
  if (window !== null && Number.isFinite(window) && window > 0) return window;
  const capacity = reading.effectiveBudgetTokens ?? ((window ?? 0) * 0.95 - DEFAULT_OUTPUT_RESERVE_TOKENS);
  return Math.max(0, Math.min(DEFAULT_WORK_BUDGET_TOKENS, capacity));
}

/**
 * 每一个阈值取「窗口比例」与「可用容量」的较小值。
 *
 * 只按窗口比例会在小窗口上失控：128K 窗口的 stop = 64K 看着保守，但窗口真正
 * 可用的容量只有 113K，等于允许一路用到 88%，系统提示与工具定义无处安放。
 * 只按容量则大窗口被压得过紧。取 min 让两条底线都成立——大窗口（1M）下比例
 * 是更紧的那条，小窗口（128K）下容量是，行为都合理。
 */
function at(basis: number, ratio: number, capacity: number): number {
  return Math.floor(Math.min(basis * ratio, capacity));
}

export function workBudget(reading: PressureReading) {
  const basis = budgetBasis(reading);
  const capacity = reading.effectiveBudgetTokens ?? basis;
  const swarm = reading.profile === 'swarm';
  // A child must finish below its 18% trigger, not the main agent's 20% target.
  // Keep the existing low/high target proportion; all other limits stay unchanged.
  const targetHigh = swarm ? SWARM_REMIND_RATIO : TARGET_HIGH_RATIO;
  const lowBasis = swarm ? basis * targetHigh / TARGET_HIGH_RATIO : basis;
  return { limit: at(basis, CAPACITY_RATIO, capacity), remind: at(basis, swarm ? SWARM_REMIND_RATIO : REMIND_RATIO, capacity),
    autoTidy: at(basis, swarm ? SWARM_AUTO_TIDY_RATIO : AUTO_TIDY_RATIO, capacity), preferTidy: at(basis, PREFER_TIDY_RATIO, capacity),
    stop: at(basis, CAPACITY_RATIO, capacity),
    targetLow: at(lowBasis, TARGET_LOW_RATIO, capacity), targetHigh: at(basis, targetHigh, capacity) };
}

/** §8: the same task/snapshot is reminded once, ≥4 normal steps apart. */
export const DEFAULT_MIN_STEP_GAP = 4;

/** §8's "本次输出预留与安全余量" — defaults; callers with better numbers pass theirs. */
export const DEFAULT_OUTPUT_RESERVE_TOKENS = 8192;
export const DEFAULT_SAFETY_MARGIN_RATIO = 0.05;

export type PressureStage = 'ok' | 'remind' | 'auto-tidy' | 'prefer-tidy' | 'capacity';

/**
 * Classify a pressure ratio into §8's bands.
 *
 * Reaching a band NEVER deletes anything by itself (§8: "达到比例不自动删除
 * 内容") — the stage only names what the agent should prefer doing next.
 */
export function pressureStage(ratio: number, profile?: PressureReading['profile']): PressureStage {
  if (ratio === Number.POSITIVE_INFINITY) return 'capacity';
  if (!Number.isFinite(ratio) || ratio < 0) return 'ok';
  if (ratio >= CAPACITY_RATIO) return 'capacity';
  if (ratio >= PREFER_TIDY_RATIO) return 'prefer-tidy';
  if (ratio >= (profile === 'swarm' ? SWARM_AUTO_TIDY_RATIO : AUTO_TIDY_RATIO)) return 'auto-tidy';
  if (ratio >= (profile === 'swarm' ? SWARM_REMIND_RATIO : REMIND_RATIO)) return 'remind';
  return 'ok';
}

export interface PressureInput {
  /** Selected by the host from agent identity, never from prompt text. */
  readonly profile?: PressureReading['profile'];
  /** The host's measured request pressure (tokenMeter.measure(session).totalTokens). */
  readonly requestTokens: number | null;
  /** The route's advertised window, in tokens. Null when not reliably known. */
  readonly windowTokens: number | null;
  /** This request's output reserve (§8 分母扣减). */
  readonly outputReserveTokens?: number;
  /** Safety margin as a ratio of the window. */
  readonly safetyMarginRatio?: number;
  /** Where the numbers came from — shown, never hidden (A21). */
  readonly source: string;
  readonly routeKey: string | null;
  readonly measuredAt?: string;
}

/**
 * Compute one pressure reading.
 *
 * `unavailable` carries the exact reason so a reader can tell "window unknown"
 * from "meter missing" — §5's three-state rule applied to telemetry.
 */
export function readPressure(input: PressureInput): Field<PressureReading> {
  const measuredAt = input.measuredAt ?? new Date().toISOString();
  if (input.requestTokens === null) {
    return unavailable(`the request pressure was not measurable (${input.source})`);
  }
  if (!Number.isFinite(input.requestTokens) || input.requestTokens < 0) {
    return unavailable(`the meter reported a negative request pressure (${input.source})`);
  }
  if (input.windowTokens === null || !Number.isFinite(input.windowTokens) || input.windowTokens <= 0) {
    // Read-only observation: the ratio is NOT computed against a guessed
    // window, and 1M is explicitly not assumed (§8).
    return unavailable(`the route window is not reliably known; refusing to guess (${input.source})`);
  }
  const reserve = input.outputReserveTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS;
  if (!Number.isFinite(reserve) || reserve < 0 || (input.safetyMarginRatio !== undefined && (!Number.isFinite(input.safetyMarginRatio) || input.safetyMarginRatio < 0 || input.safetyMarginRatio >= 1))) return unavailable('invalid reserve or safety margin');
  const margin = Math.floor(input.windowTokens * (input.safetyMarginRatio ?? DEFAULT_SAFETY_MARGIN_RATIO));
  const effectiveBudget = input.windowTokens - reserve - margin;
  return known({
    ...(input.profile === 'swarm' ? { profile: input.profile } : {}),
    source: input.source,
    windowTokens: input.windowTokens,
    requestTokens: input.requestTokens,
    measuredAt,
    effectiveBudgetTokens: effectiveBudget,
    routeKey: input.routeKey,
  });
}

/** Ratio of the request against the model window — the same denominator every threshold uses. */
export function effectiveRatio(reading: PressureReading): number {
  const window = reading.windowTokens;
  if (window === null || window <= 0) return Number.NaN;
  const limit = workBudget(reading).limit;
  if (limit <= 0) return Number.POSITIVE_INFINITY;
  return reading.requestTokens === null ? Number.NaN : reading.requestTokens / window;
}

/**
 * A21's reminder gate.
 *
 * One nudge per snapshot per route; re-armed by a route/window change; silent
 * for at least `minStepGap` agent steps in between. The gate never blocks a
 * compaction — §8's reminders are advice, and "没有安全候选就说明原因".
 */
export class ReminderGate {
  private lastReminderAtStep: number | null = null;
  private lastReminderSnapshotId: string | null = null;
  private lastReminderRoute: string | null = null;

  constructor(private readonly minStepGap: number = DEFAULT_MIN_STEP_GAP) {}

  /**
   * Decide whether the agent should be told about `stage` now.
   *
   * `stage === 'ok'` always answers false and does not mutate the gate.
   */
  shouldRemind(stage: PressureStage, currentStep: number, snapshotId: string, routeKey: string | null): boolean {
    if (stage === 'ok') return false;
    const routeChanged = this.lastReminderRoute !== routeKey;
    // A route/window change is a fresh situation (A21: 重新计量): it re-arms
    // the gap; everything else needs BOTH a new snapshot AND the min gap.
    const snapshotChanged = this.lastReminderSnapshotId !== snapshotId;
    const gapOk = this.lastReminderAtStep === null || currentStep - this.lastReminderAtStep >= this.minStepGap;
    if (!(routeChanged || (snapshotChanged && gapOk))) return false;
    this.lastReminderAtStep = currentStep;
    this.lastReminderSnapshotId = snapshotId;
    this.lastReminderRoute = routeKey;
    return true;
  }

  /** A route or window change re-arms everything (A21: 重新计量). */
  rearm(routeKey: string | null): void {
    if (this.lastReminderRoute === routeKey) return;
    this.lastReminderSnapshotId = null;
    this.lastReminderAtStep = null;
    this.lastReminderRoute = routeKey;
  }
}

export function createReminderGate(minStepGap?: number): ReminderGate {
  return new ReminderGate(minStepGap);
}
