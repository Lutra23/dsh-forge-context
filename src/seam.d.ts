/**
 * Structural declarations for the seam packages this plugin calls.
 *
 * READ THIS BEFORE TRUSTING A TYPECHECK.
 *
 * These are AUTHORED FROM MEASUREMENT, not copied from the kernel. They exist
 * only because the shipped host does not carry its own declarations:
 * `scripts/sync-seam-types.cjs` reads each package's `exports`/`types` map and
 * finds `lib/types/index.d.ts` declared but absent — that directory holds
 * `.js` files only. The build strips declarations while `package.json` keeps
 * pointing at them. So there is nothing official to check against.
 *
 * Consequences, stated plainly:
 *
 *   * `tsc` can catch typos, wrong arity, and misspelled fields INSIDE this
 *     package. That is the whole of what it proves.
 *   * `tsc` CANNOT prove the host agrees. A method named right here but absent
 *     at runtime typechecks clean and fails in production.
 *   * The real verifier is `scripts/probe-cc01-*.cjs`, which runs against the
 *     installed 0.2.0-rc.2 bytes. Evidence lives there, never here.
 *
 * Every member below was observed on this host; where a shape was measured
 * rather than guessed, the probe that measured it is named.
 */

declare module '@deepseek-ai/cordis' {
  /** Opaque service token type; the plugin only ever passes these through. */
  export type Disposable = () => void;

  export class Service {
    constructor(ctx: Context, name: string);
    protected readonly ctx: Context;
  }

  export class Context {
    /** Load a plugin class; resolves once it is admitted (possibly still pending). */
    plugin(plugin: unknown, config?: unknown): Promise<unknown>;
    /**
     * Resolve a registered service, or `undefined`.
     *
     * Note the asymmetry measured in CC01 §9.2: `plugin()` resolving does NOT
     * mean the service exists, because an unmet `inject` leaves a plugin
     * pending. Only this call answers "is it active".
     */
    get<T = unknown>(name: string): T | undefined;
    on(event: string, listener: (...args: never[]) => unknown): Disposable;
    effect(effect: unknown, label?: string): Disposable;
    waterfall<T>(event: string, args: unknown, fallback: () => T): T;
    readonly logger: {
      info(message: string): void;
      warn(message: string): void;
      error(message: string): void;
    };
  }
}

declare module '@deepseek-ai/dsh-session' {
  /** Branded sequence number of one durable session event. */
  export type SessionSeq = number & { readonly __sessionSeq?: unique symbol };
  export type SessionId = string & { readonly __sessionId?: unique symbol };

  /** One durable event row, as stored. Field set measured by probe-log-shape. */
  export interface SessionEvent {
    readonly type: string;
    readonly seq: number;
    readonly time?: number;
    readonly surfaceOp?: { readonly op: string; readonly startSeq?: number; readonly endSeq?: number };
    readonly sourceEventSeqs?: readonly number[];
    readonly data: unknown;
  }

  /** Derived surface: the ordered node seqs currently visible, plus a generation. */
  export interface SessionSurface {
    readonly nodes: readonly number[];
    readonly replaceGeneration: number;
  }

  /**
   * The append-only session log and its derived message history.
   *
   * `append` is the single durable write; the five independent gates that
   * decide whether a payload survives are documented in CC00 §3.
   */
  export class Session {
    readonly id: string;
    readonly seq: number;
    readonly surface: SessionSurface;
    readonly header: unknown;
    append(type: string, data: unknown, opts?: {
      surfaceOp?: { op: 'append' | 'replace'; startSeq?: number; endSeq?: number } | 'append' | 'replace';
      sourceEventSeqs?: readonly number[];
    }): SessionEvent;
    eventAt(seq: number): SessionEvent | undefined;
    snapshotEvents(): readonly SessionEvent[];
    deriveMessages(): readonly unknown[];
    deriveEventMessage(seq: number): unknown;
    requestHeader(): unknown;
    isOwnSeq(seq: number): boolean;
    ownEvents(): readonly SessionEvent[];
    /**
     * Detached session from a decoded seed. THE entry point for rebuilding a
     * session out of a log.
     *
     * Measured: the bare constructor is
     * `constructor(id, seed, header, mode = 'snapshot', inheritedEventCount, projections)`
     * — the 4th positional argument is `mode`, NOT the count. So the natural
     * looking `new Session(id, seed, header, inheritedEventCount)` puts the
     * count into `mode` and is then rejected with "seeded session requires an
     * inherited event count", which points at the wrong parameter.
     *
     * 11 of the 84 decodable sessions on this host are seeded (they carry a
     * `parentSession`), so getting this wrong silently drops a whole class of
     * sessions rather than reading the wrong one.
     */
    static create(
      id: string,
      seed: readonly SessionEvent[],
      header: unknown,
      inheritedEventCount: number,
      projections?: readonly unknown[],
    ): Session;
    /** Same, adopting an independently owned seed; `eventState` replaces `mode`. */
    static fromRestore(
      id: string,
      seed: readonly SessionEvent[],
      header: unknown,
      inheritedEventCount: number,
      eventState: unknown,
      projections?: readonly unknown[],
    ): Session;
  }

  /**
   * Owns the session lifecycle and the durability barrier.
   *
   * `flush` is documented in the kernel as "THE flush entry point" and returns
   * whether at least one durability listener participated — measured true/false
   * in CC01 §10.3. A `false` means the events are in memory only.
   */
  export class SessionStore extends Service {
    create(id?: string, options?: unknown): Session;
    flush(session: Session): Promise<boolean>;
    get(id: string): Session | undefined;
    list(): readonly Session[];
    liveEntryFor(session: Session): unknown;
  }

  /**
   * The closed set of event types the host understands.
   *
   * A `Set`, not an array — measured: `constructor.name === 'Set'`, `size 59`,
   * `has` is a function and `includes` is undefined. An earlier revision of
   * this file declared it `readonly string[]`, which typechecked happily and
   * blew up at runtime on `.includes()`; nothing in `tsc` can catch a wrong
   * declaration here, which is why the probe is the authority.
   */
  export const KNOWN_SESSION_EVENT_TYPES: ReadonlySet<string>;
  export const SESSION_FORMAT_VERSION: number;
}

declare module '@deepseek-ai/dsh-compaction' {
  import type { Service, Context } from '@deepseek-ai/cordis';

  /** Branded compaction identity; construct with {@link CompactionId}. */
  export type CompactionIdValue = string & { readonly __compactionId?: unique symbol };

  /** The closed set of manual-compaction failure codes the kernel produces. */
  export type ManualCompactionErrorCode =
    | 'busy' | 'cancelled' | 'changed' | 'summary' | 'commit' | 'persistence';

  export class ManualCompactionError extends Error {
    readonly code: ManualCompactionErrorCode;
    constructor(code: ManualCompactionErrorCode, message: string, options?: { cause?: unknown });
  }

  /** Base class; registers itself as the single `ctx.compaction` service. */
  export class CompactionEngine extends Service {
    constructor(ctx: Context);
  }

  export function CompactionId(id: string): CompactionIdValue;

  /**
   * Official checkpoint identity for the replacement user message.
   * Never hand-roll a `source.plugin === 'compact'` predicate — CC00 §2.
   */
  export function compactCheckpointSource(compactionId: CompactionIdValue, sourceCommandId?: string): unknown;
  export function isCompactCheckpointSource(source: unknown): boolean;

  /** Tool-pairing guards; both throw when the seq is absent from the surface. */
  export function toolPairingBalancedBefore(session: unknown, seq: number): boolean;
  export function toolPairingBalancedAfter(session: unknown, seq: number): boolean;
}

declare module '@deepseek-ai/dsh-compaction-basic' {
  import type { CompactionEngine } from '@deepseek-ai/dsh-compaction';

  /** Options accepted by the underlying single-block transaction. */
  export interface CompactSurfaceRegionOptions {
    readonly owner: 'current-turn' | null;
    readonly stability: 'whole-surface' | 'selected-span';
    readonly sourceCommandId?: string;
    /** Durability barrier. When omitted the transaction completes WITHOUT one. */
    readonly flush?: () => Promise<void>;
  }

  export interface CompactionResult {
    readonly shadowedRange: { readonly start: number; readonly end: number };
    readonly shadowedSeqs: readonly number[];
    readonly shadowedTokenCount: number;
    readonly endSeq: number;
  }

  /**
   * The official backend. `summarize()` is documented as the SOLE subclass
   * customization hook; the replay and durable mutation strategy stays fixed.
   */
  export class BasicCompactionEngine extends CompactionEngine {
    static inject: readonly string[];
    /** Measured body: `constructor(ctx, config = {})` -> `super(ctx)` then `resolveConfig`. */
    constructor(ctx: import('@deepseek-ai/cordis').Context, config?: unknown);
    /**
     * Compact one inclusive positional range from the agent-owned surface.
     *
     * Measured behaviour (CC01 §2.2, §10.4):
     *   * `owner: 'current-turn'`, `stability: 'whole-surface'`, NO flush.
     *   * Rejects when no turn is open, before writing anything.
     *   * Does NOT pre-check an aborted signal; failures are rethrown RAW,
     *     never wrapped in {@link ManualCompactionError}.
     */
    compactRegion(start: number, end: number, agent: unknown, signal?: AbortSignal): Promise<CompactionResult>;
    /**
     * Manual path: `owner: null`, `stability: 'selected-span'`, flush included.
     * Note the parameter order measured in CC01 §2 — signal precedes the id.
     */
    compactNow(agent: unknown, signal: AbortSignal, sourceCommandId?: string): Promise<CompactionResult | null>;
    compactIfNeeded(agent: unknown, trigger: 'pressure' | 'context-overflow', signal?: AbortSignal): Promise<CompactionResult | null>;
    /** The sole supported override point. */
    summarize(input: unknown, agent: unknown, signal?: AbortSignal): Promise<SummarizeResult>;
  }

  /**
   * What an override must return.
   *
   * `summary` is consumed by `frameSummary()` and priced by the meter against
   * the shadowed span; anything else is spread into the committed
   * `compaction/summary` event. `rawOutput` is the ONLY durable carrier for
   * plugin ledger fields (CC00 §7, confirmed on a real event in CC01 §10.7).
   */
  export interface SummarizeResult {
    readonly summary: readonly unknown[];
    readonly provider?: string;
    readonly model?: string;
    readonly maxTokens?: number;
    readonly usage?: unknown;
    readonly rawOutput?: string;
    readonly llmStreamCall?: boolean;
  }
}

declare module '@deepseek-ai/dsh-token-meter' {
  import type { Service, Context } from '@deepseek-ai/cordis';
  import type { Session } from '@deepseek-ai/dsh-session';

  export interface PricedNode {
    readonly seq: number;
    /** Route-priced tokens; the NO_GAIN guard compares against the sum of these. */
    readonly tokens: number;
    readonly heuristicTokens: number;
  }

  export interface Measurement {
    readonly nodes: readonly PricedNode[];
    readonly totalTokens: number;
  }

  export class TokenMeter extends Service {
    static inject: readonly string[];
    constructor(ctx: Context);
    /** Throws when the priced surface does not match the session surface. */
    measure(session: Session): Measurement;
    estimateMessage(message: unknown): number;
  }
}

declare module '@deepseek-ai/dsh-llm' {
  export interface ContentBlock {
    readonly type: string;
    readonly text?: string;
  }

  export function createUserMessage(input: { content: readonly ContentBlock[]; source?: unknown }): unknown;
  export function createAssistantMessage(input: { content: readonly ContentBlock[]; source?: unknown }): unknown;
  export function createSystemMessage(text: string): unknown;
  export function createDeveloperMessage(input: { content: readonly ContentBlock[]; source?: unknown }): unknown;
}
