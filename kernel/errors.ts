/**
 * CC01 error vocabulary and the engine-error classifier.
 *
 * The design (§7.1) fixes a closed set of error codes for the model-facing
 * tools. Two things measured on the host shape how they are produced here:
 *
 *  1. `compactSurfaceRegion` rethrows RAW on the `current-turn` path — only the
 *     `owner === null` manual path is wrapped in `ManualCompactionError`
 *     (CC01 §5). A tool call can only ever take the unwrapped path, so the
 *     classifier must handle plain `Error`s, private error classes, and abort
 *     reasons, not just a tidy enum.
 *
 *  2. `flush()` has no wrapping at all — `compactRegion` does not even pass one
 *     (CC01 §4). Turning a failed barrier into `NEEDS_RECONCILIATION` is this
 *     plugin's job.
 *
 * Recognising a kernel error therefore means matching text the kernel never
 * promised to keep stable. That is brittle by nature, so this module NEVER
 * guesses: `classifyKnownError` returns `null` for anything it does not
 * recognise, and the caller must then decide using the one signal that is not
 * brittle — what actually landed in the log.
 */

/**
 * Model-facing error codes.
 *
 * The first ten are the design's closed set. Three are additions, each because
 * the design's list has no member for a condition the kernel or this plugin
 * genuinely produces:
 *
 *   * `BUSY` — the kernel raises `ManualCompactionError('busy')` when a
 *     compaction is already open or the agent is not idle.
 *   * `OPERATION_CONFLICT` — the design requires that the same `operationId`
 *     with a different request be refused, but the closed set has no code for
 *     it. Overloading `STALE_SNAPSHOT` was the first attempt and the
 *     implementation probe showed why it is wrong: that code's next action is
 *     "refresh your candidates", advice that is actively misleading here,
 *     because the candidate is fine and the id is the problem.
 *   * `INVALID_SUMMARY` — A15 asks that an empty or malformed summary be a
 *     PARAMETER error, distinct from NO_GAIN: "无收益" describes a span whose
 *     numbers do not work, while a summary with no body or no required fields
 *     was never a compressible proposal at all. Refusing it as NO_GAIN would
 *     invite the model to pad the text until the arithmetic passes, which is
 *     the exact opposite of the design's "不声称语义无损".
 */
export type ForgeContextErrorCode =
  | 'STALE_SNAPSHOT'
  /** WP1: 候选引用的 seq 被 replace 遮蔽（不是被压缩吃掉），需要重新签发。 */
  | 'SPAN_SHADOWED'
  | 'PROTECTED_RANGE'
  | 'INVALID_SPAN'
  | 'EVIDENCE_STALE'
  | 'ENGINE_UNAVAILABLE'
  | 'NO_GAIN'
  | 'BUDGET_EXCEEDED'
  | 'CANCELLED'
  | 'NEEDS_RECONCILIATION'
  | 'UNSUPPORTED_HOST'
  | 'BUSY'
  | 'OPERATION_CONFLICT'
  | 'INVALID_SUMMARY';

/** What the caller should do next. Returned with every failure; never a bare "retry". */
export type NextAction =
  | 'refresh-candidates'
  | 'revise-summary'
  | 'narrow-range'
  | 'drop-protected-refs'
  | 'wait-for-idle'
  | 're-observe-log'
  | 'report-to-user';

export interface ForgeContextErrorInit {
  readonly nextAction: NextAction;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

/** The only error type this plugin throws at its boundary. */
export class ForgeContextError extends Error {
  readonly code: ForgeContextErrorCode;
  readonly nextAction: NextAction;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(code: ForgeContextErrorCode, message: string, init: ForgeContextErrorInit) {
    super(message, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = 'ForgeContextError';
    this.code = code;
    this.nextAction = init.nextAction;
    this.detail = init.detail ?? {};
  }
}

/** Abort-shaped errors: `AbortSignal.throwIfAborted` may throw the signal's reason. */
export function isAbortError(error: unknown): boolean {
  if (error instanceof Error) return error.name === 'AbortError';
  return false;
}

/** Narrow an unknown to something with a string `code`, without trusting it. */
function codeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as { code?: unknown }).code;
  return typeof value === 'string' ? value : undefined;
}

function nameOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const value = (error as { name?: unknown }).name;
  return typeof value === 'string' ? value : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '';
}

/**
 * Text fragments the kernel actually emits, each paired with the code it means.
 *
 * Every entry was observed on 0.2.0-rc.2; none is inferred from a doc. They are
 * matched against the message only as a LAST resort, after `name` and `code`,
 * because text is the least stable signal available.
 */
const MESSAGE_MATCHERS: readonly (readonly [string, ForgeContextErrorCode, NextAction])[] = [
  // `summarizeCompaction` prices the framed summary against the shadowed span.
  ['summary is not smaller than the shadowed content', 'NO_GAIN', 'narrow-range'],
  // `validateSurfaceRegion` — an endpoint is no longer on the surface.
  ['not found in surface', 'INVALID_SPAN', 'refresh-candidates'],
  // `Session.append` refuses to replace a node it deems the protected head.
  ['holds the system prompt', 'PROTECTED_RANGE', 'narrow-range'],
  ['cannot shadow the protected system head', 'PROTECTED_RANGE', 'narrow-range'],
  // A tool call is always inside a turn, so this indicates a caller bug, not a
  // recoverable host condition. Surfacing it as recoverable would hide it.
  ['no open turn', 'UNSUPPORTED_HOST', 'report-to-user'],
];

/**
 * Map a kernel failure onto the design's vocabulary, or `null` when it is not
 * recognised.
 *
 * Returning `null` is deliberate. A default would silently label an unknown
 * failure — possibly a partially committed transaction — as something harmless,
 * and a wrong-but-confident code is worse than an admitted gap. Callers resolve
 * the gap by observing the log, which is evidence rather than inference.
 */
export function classifyKnownError(error: unknown): ForgeContextError | null {
  if (error instanceof ForgeContextError) return error;

  if (isAbortError(error)) {
    return new ForgeContextError('CANCELLED', 'compaction was cancelled', {
      nextAction: 'report-to-user',
      cause: error,
    });
  }

  // Private to `dsh-compaction-basic` and not exported, so `name` is the only
  // handle. It means the span stopped being a valid replacement target while
  // the summary was being produced.
  if (nameOf(error) === 'SurfaceChangedError') {
    return new ForgeContextError('STALE_SNAPSHOT', messageOf(error) || 'the selected span changed', {
      nextAction: 'refresh-candidates',
      cause: error,
    });
  }

  // The manual path's wrapped union. A tool call cannot reach it, but `/compact`
  // shares the process, so interpreting it costs nothing and avoids a mystery.
  const code = codeOf(error);
  if (code !== undefined) {
    switch (code) {
      case 'busy':
        return new ForgeContextError('BUSY', messageOf(error) || 'a compaction is already in progress', {
          nextAction: 'wait-for-idle',
          cause: error,
        });
      case 'cancelled':
        return new ForgeContextError('CANCELLED', messageOf(error) || 'compaction was cancelled', {
          nextAction: 'report-to-user',
          cause: error,
        });
      case 'changed':
        return new ForgeContextError('STALE_SNAPSHOT', messageOf(error) || 'history changed', {
          nextAction: 'refresh-candidates',
          cause: error,
        });
      case 'summary':
        return new ForgeContextError('NO_GAIN', messageOf(error) || 'summary was not smaller', {
          nextAction: 'narrow-range',
          cause: error,
        });
      case 'commit':
      case 'persistence':
        return new ForgeContextError('NEEDS_RECONCILIATION', messageOf(error) || 'durability unconfirmed', {
          nextAction: 're-observe-log',
          cause: error,
        });
      default:
        // An unrecognised code is not an invitation to guess its family.
        break;
    }
  }

  const message = messageOf(error);
  for (const [fragment, errorCode, nextAction] of MESSAGE_MATCHERS) {
    if (message.includes(fragment)) {
      return new ForgeContextError(errorCode, message, { nextAction, cause: error });
    }
  }
  return null;
}

/**
 * Codes whose attempt may have left durable writes behind.
 *
 * The design forbids reporting `committed` or a rollback it cannot prove
 * (§6.1, §6.3), so the caller must treat these as "go read the log" rather than
 * "the attempt failed, try again".
 */
export function mayHaveWritten(code: ForgeContextErrorCode): boolean {
  return code === 'NEEDS_RECONCILIATION';
}
