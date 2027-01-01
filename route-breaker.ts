/**
 * Per-route circuit breaker for sidecar / T2 compression models.
 *
 * Prevents a broken model route (e.g. persistent STREAM_ERROR / 5xx / timeout)
 * from stalling every pre-step or idle fold. After `threshold` consecutive
 * transport/model failures, the route enters cooldown for `cooldownMs`,
 * skipping network calls immediately and falling back to `fallbackRoute` or
 * deterministic synthesis. Once cooldown expires, one probe is permitted:
 * success resets the breaker, failure re-opens cooldown immediately.
 */

export const DEFAULT_BREAKER_THRESHOLD = 3;
export const DEFAULT_BREAKER_COOLDOWN_MS = 300_000;

export interface RouteIdentity {
  readonly provider: string;
  readonly model: string;
}

export interface RouteBreakerState {
  readonly failures: number;
  readonly openUntil: number;
  readonly open: boolean;
}

interface BreakerEntry {
  failures: number;
  openUntil: number;
  lastFailureAt: number;
  probing: boolean;
}

export class RouteBreaker {
  private readonly threshold: number;
  private readonly cooldownMs: number;
  private readonly decayWindowMs: number;
  private readonly nowFn: () => number;
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(options?: {
    readonly threshold?: number;
    readonly cooldownMs?: number;
    readonly decayWindowMs?: number;
    readonly now?: () => number;
  }) {
    const threshold = options?.threshold ?? DEFAULT_BREAKER_THRESHOLD;
    const cooldownMs = options?.cooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS;
    const decayWindowMs = options?.decayWindowMs ?? 600_000;
    this.threshold = Number.isSafeInteger(threshold) && threshold > 0 ? threshold : DEFAULT_BREAKER_THRESHOLD;
    this.cooldownMs = Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : DEFAULT_BREAKER_COOLDOWN_MS;
    this.decayWindowMs = Number.isFinite(decayWindowMs) && decayWindowMs > 0 ? decayWindowMs : 600_000;
    this.nowFn = options?.now ?? Date.now;
  }

  private keyOf(route: RouteIdentity): string {
    return `${route.provider}\u0000${route.model}`;
  }

  canAttempt(route: RouteIdentity, now = this.nowFn()): boolean {
    const entry = this.entries.get(this.keyOf(route));
    if (entry === undefined) return true;
    return now >= entry.openUntil && !entry.probing;
  }

  /** Claim the one half-open probe slot; closed routes need no reservation. */
  tryAcquire(route: RouteIdentity, now = this.nowFn()): boolean {
    const entry = this.entries.get(this.keyOf(route));
    if (entry === undefined) return true;
    if (now < entry.openUntil) return false;
    if (entry.openUntil === 0) return true;
    if (entry.probing) return false;
    entry.probing = true;
    return true;
  }

  releaseProbe(route: RouteIdentity): void {
    const entry = this.entries.get(this.keyOf(route));
    if (entry !== undefined) entry.probing = false;
  }

  recordSuccess(route: RouteIdentity): void {
    this.entries.delete(this.keyOf(route));
  }

  recordFailure(route: RouteIdentity, now = this.nowFn()): RouteBreakerState {
    const key = this.keyOf(route);
    const entry = this.entries.get(key) ?? {
      failures: 0,
      openUntil: 0,
      lastFailureAt: 0,
      probing: false,
    };
    const wasHalfOpen = entry.openUntil > 0 && now >= entry.openUntil;
    const wasOpen = now < entry.openUntil;
    if (!wasOpen && !wasHalfOpen
      && entry.lastFailureAt > 0 && now - entry.lastFailureAt >= this.decayWindowMs) {
      entry.failures = 0;
    }
    entry.probing = false;
    entry.failures += 1;
    entry.lastFailureAt = now;
    if (wasHalfOpen || entry.failures >= this.threshold) {
      entry.openUntil = now + this.cooldownMs;
    }
    this.entries.set(key, entry);
    return {
      failures: entry.failures,
      openUntil: entry.openUntil,
      open: now < entry.openUntil,
    };
  }

  stateOf(route: RouteIdentity, now = this.nowFn()): RouteBreakerState {
    const entry = this.entries.get(this.keyOf(route));
    if (entry === undefined) return { failures: 0, openUntil: 0, open: false };
    return {
      failures: entry.failures,
      openUntil: entry.openUntil,
      open: now < entry.openUntil,
    };
  }

  reset(route?: RouteIdentity): void {
    if (route === undefined) {
      this.entries.clear();
      return;
    }
    this.entries.delete(this.keyOf(route));
  }
}

export const sharedRouteBreaker = new RouteBreaker();
