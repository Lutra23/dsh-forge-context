/**
 * Prompt-too-long retry for the manual summarize path (WP4).
 *
 * Measured reality this module is built on:
 *
 *   - The plugin never calls a model for authored summaries; the ONLY model
 *     call in this package happens when a native `/compact` runs and
 *     `super.summarize` (kernel `BasicCompactionEngine`) is invoked.
 *   - The kernel types `summarize(input: unknown, ...)` — the input shape is
 *     NOT documented and must not be bet on. Retrying a narrowed input is only
 *     allowed when the shape is positively recognized; anything else degrades
 *     to a classified, actionable error instead of a silent mis-slice.
 *   - PTL is deterministic: retrying the identical input is guaranteed futile,
 *     so each attempt MUST narrow (drop the oldest API rounds) or give up.
 *
 * Strategy: guard → narrow → retry, with the round boundary supplied by the
 * SAME classifier the tail window uses (`classifyRoundRole`), so "what counts
 * as a round" can never drift between the two features.
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { classifyRoundRole } from '../state/rounds.js';

/** Attempts include the first one; the blueprint's "最多 3 次". */
export const PTL_MAX_ATTEMPTS = 3;
/** How many leading rounds each retry drops. */
export const PTL_DROP_ROUNDS_PER_ATTEMPT = 1;

/**
 * Lowercase substrings that identify a prompt-too-long failure. Matched against
 * the error's `message` only — same last-resort posture as `errors.ts`, because
 * provider texts are the least stable signal available. Extend this list, not
 * the callers, when a new provider wording shows up.
 */
const PTL_MARKERS: readonly string[] = [
  'prompt too long',
  'prompt is too long',
  'context length exceeded',
  'context_length_exceeded',
  'maximum context length',
  'exceed context limit',
  'exceeds the context window',
  'request too large for model',
  'input length and max_tokens',
];

/** Whether an error looks like the model window rejecting the summary request. */
export function isPromptTooLongError(error: unknown): boolean {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (message.length === 0) return false;
  const lower = message.toLowerCase();
  return PTL_MARKERS.some((marker) => lower.includes(marker));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Array properties a recognized summary input may carry its events under. */
const EVENT_PROPERTIES: readonly string[] = ['events', 'nodes', 'messages'];

/**
 * Drop the oldest `count` API rounds from a positively-recognized event array,
 * using the shared round boundary. Returns null when nothing can be dropped.
 */
function narrowEvents(events: readonly unknown[], count: number): unknown[] | null {
  if (events.length === 0) return null;
  // Round boundaries only over event-shaped elements. Anything else is not a
  // shape this module was measured against — refuse rather than guess.
  for (const event of events) {
    if (!isRecord(event) || typeof event['type'] !== 'string') return null;
  }
  // Split into rounds by position, same rule as the tail window.
  const boundaries: number[] = [];
  let holdsReply = false;
  for (let index = 0; index < events.length; index += 1) {
    const role = classifyRoundRole(events[index] as unknown as SessionEvent);
    if ((role === 'prompt' || role === 'reply') && holdsReply) boundaries.push(index);
    if (role === 'reply') holdsReply = true;
  }
  const cut = boundaries[count - 1];
  if (cut === undefined || cut <= 0) return null; // fewer rounds than we drop
  return events.slice(cut);
}

/**
 * Narrow a summarize input by dropping the oldest rounds.
 *
 * Recognized shapes (measured candidates, nothing invented):
 *   - a plain array of event-shaped objects;
 *   - a record carrying one of EVENT_PROPERTIES as such an array.
 * Returns the narrowed input, or null when the shape is unrecognized — the
 * caller must then NOT retry, because an identical request cannot succeed.
 */
export function dropOldestRounds(input: unknown, count: number): unknown {
  if (count <= 0) return null;
  if (Array.isArray(input)) {
    const narrowed = narrowEvents(input, count);
    return narrowed;
  }
  if (isRecord(input)) {
    for (const key of EVENT_PROPERTIES) {
      const value = input[key];
      if (!Array.isArray(value)) continue;
      const narrowed = narrowEvents(value, count);
      if (narrowed === null) continue;
      return { ...input, [key]: narrowed };
    }
  }
  return null;
}

export type PtlRetryOutcome<T> =
  | { readonly ok: true; readonly value: T; readonly attempts: number }
  | { readonly ok: false; readonly reason: 'budget' | 'unrecognized-input'; readonly attempts: number };

/**
 * Run `invoke` with round-narrowed retries on prompt-too-long failures.
 *
 * `invoke` receives the (possibly narrowed) input and must be side-effect free
 * per call — the transaction owns durability, not this helper. Pure and
 * kernel-free on purpose so the retry policy is probe-testable without peers.
 */
export async function summarizeWithPtlRetry<T>(
  invoke: (input: unknown) => Promise<T>,
  input: unknown,
  options: { readonly maxAttempts?: number; readonly dropPerAttempt?: number } = {},
): Promise<PtlRetryOutcome<T>> {
  const maxAttempts = options.maxAttempts ?? PTL_MAX_ATTEMPTS;
  const dropPerAttempt = options.dropPerAttempt ?? PTL_DROP_ROUNDS_PER_ATTEMPT;
  let current: unknown = input;
  let attempts = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    attempts += 1;
    try {
      const value = await invoke(current);
      return { ok: true, value, attempts };
    } catch (error) {
      if (!isPromptTooLongError(error)) throw error;
      if (attempts >= maxAttempts) {
        return { ok: false, reason: 'budget', attempts };
      }
      const narrowed = dropOldestRounds(current, dropPerAttempt);
      // Unrecognized shape or nothing left to drop: an identical retry is
      // deterministic-futile. Report budget exhaustion with the same next
      // action the caller maps to a narrower span.
      if (narrowed === null) {
        return { ok: false, reason: 'unrecognized-input', attempts };
      }
      current = narrowed;
    }
  }
}
