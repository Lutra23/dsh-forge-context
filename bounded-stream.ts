/**
 * Bounded consumption of a foreign async iterable.
 *
 * A provider adapter is not obliged to honour AbortSignal. A stream may keep a
 * pending `next()` forever, or its `return()` may never settle. The caller must
 * still return in bounded time, so this module races every read against one
 * deadline/abort latch and closes the iterator fire-and-forget. It never awaits
 * cleanup: waiting there would reintroduce the hang this guard exists to stop.
 */

import type { NoteRoute } from './sidecar-note.js';
import {
  diagnosticOf,
  makeDiagnostic,
  reasonDiagnostic,
  routeOf,
  type SynthesisDiagnostic,
  type SynthesisRoute,
} from './synthesis-diagnostics.js';

export interface BoundedTextStreamOptions {
  /** `signal` aborts on the parent abort or the local deadline. */
  open(signal: AbortSignal): AsyncIterable<unknown>;
  signal?: AbortSignal | undefined;
  timeoutMs: number;
  maxChars: number;
  textOf(chunk: unknown): string;
  route?: NoteRoute | SynthesisRoute | undefined;
}

export type BoundedTextStreamResult =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | {
      readonly ok: false;
      readonly reason: 'cancelled' | 'timeout' | 'stream-error' | 'tool-call' | 'aborted';
      readonly diagnostic: SynthesisDiagnostic;
    };

export interface BoundedStageStreamOptions {
  open(signal: AbortSignal): AsyncIterable<unknown>;
  signal?: AbortSignal | undefined;
  timeoutMs: number;
  maxChars?: number | undefined;
}

export interface BoundedStageStreamDiagnostic {
  readonly code?: string;
  readonly status?: number;
}

export type BoundedStageStreamResult =
  | { readonly ok: true; readonly text: string; readonly usage?: unknown }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly diagnostic?: BoundedStageStreamDiagnostic;
    };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function ownData(value: unknown, key: string): unknown {
  try {
    if (!isRecord(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

interface ChunkFault {
  readonly reason: string;
  readonly failure?: unknown;
}

/** Classify only the toolkit's documented chunk shapes. */
function chunkFault(chunk: unknown): ChunkFault | undefined {
  if (!isRecord(chunk)) return undefined;
  const type = ownData(chunk, 'type');
  if (type === 'error') {
    return { reason: 'stream-error', failure: ownData(chunk, 'failure') ?? ownData(chunk, 'error') };
  }
  if (type === 'aborted') return { reason: 'cancelled' };
  if (type === 'tool-call' || type === 'tool-call-delta'
    || (type === 'block-start' && ownData(chunk, 'blockType') === 'tool-call')) {
    return { reason: 'tool-call' };
  }
  if (type !== 'finish') return undefined;
  const finishReason = ownData(chunk, 'reason');
  const kind = ownData(finishReason, 'kind');
  if (typeof kind !== 'string' || kind === '' || kind === 'stop') return undefined;
  return {
    reason: `finish-${kind.replace(/[^a-z0-9-]/gi, '-')}`,
    failure: ownData(finishReason, 'failure'),
  };
}

function closeSoon(iterator: AsyncIterator<unknown>): void {
  try {
    const closed = iterator.return?.();
    if (closed !== undefined && typeof (closed as Promise<unknown>).then === 'function') {
      void (closed as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // A broken iterator is already a fallback; cleanup must not throw.
  }
}

export async function consumeBoundedText(
  options: BoundedTextStreamOptions,
): Promise<BoundedTextStreamResult> {
  const route = routeOf(options.route);
  const parent = options.signal;
  if (parent?.aborted === true) {
    return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 2_147_483_647) : 1;
  const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars > 0
    ? options.maxChars : 8_000;
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let interruptReason: 'cancelled' | 'timeout' | undefined;
  let interruptResolve: ((reason: 'cancelled' | 'timeout') => void) | undefined;
  const interrupted = new Promise<'cancelled' | 'timeout'>((resolve) => {
    interruptResolve = resolve;
  });
  const interrupt = (reason: 'cancelled' | 'timeout'): void => {
    if (interruptReason !== undefined) return;
    interruptReason = reason;
    interruptResolve?.(reason);
  };
  const onAbort = (): void => {
    cancelled = true;
    controller.abort(parent?.reason);
    interrupt('cancelled');
  };
  if (parent !== undefined) parent.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('bounded stream timeout'));
    interrupt('timeout');
  }, timeoutMs);

  let iterator: AsyncIterator<unknown> | undefined;
  try {
    const stream = options.open(controller.signal);
    const candidate = (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
    if (typeof candidate !== 'function') {
      return {
        ok: false,
        reason: 'stream-error',
        diagnostic: reasonDiagnostic('stream-error', 'draft', route),
      };
    }
    iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    let text = '';
    let truncated = false;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (controller.signal.aborted) {
        if (timedOut) return { ok: false, reason: 'timeout', diagnostic: makeDiagnostic('TIMEOUT', 'draft', route) };
        if (cancelled) return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        controller.abort(new Error('bounded stream timeout'));
        interrupt('timeout');
      }
      const raced = await Promise.race([
        iterator.next().then(
          (value) => ({ kind: 'next' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        interrupted.then((reason) => ({ kind: 'interrupt' as const, reason })),
      ]);
      if (raced.kind === 'interrupt') {
        if (raced.reason === 'timeout') {
          return { ok: false, reason: 'timeout', diagnostic: makeDiagnostic('TIMEOUT', 'draft', route) };
        }
        return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
      }
      if (raced.kind === 'error') {
        if (timedOut) return { ok: false, reason: 'timeout', diagnostic: makeDiagnostic('TIMEOUT', 'draft', route) };
        if (cancelled) return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
        return {
          ok: false,
          reason: 'stream-error',
          diagnostic: diagnosticOf(raced.error, 'draft', route),
        };
      }
      const step = raced.value;
      if (step.done === true) break;
      const fault = chunkFault(step.value);
      if (fault !== undefined) {
        if (fault.reason === 'cancelled') {
          return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
        }
        if (fault.reason === 'tool-call') {
          return {
            ok: false,
            reason: 'tool-call',
            diagnostic: reasonDiagnostic('stream-error', 'draft', route),
          };
        }
        return {
          ok: false,
          reason: 'stream-error',
          diagnostic: reasonDiagnostic(fault.reason, 'draft', route, { failure: fault.failure }),
        };
      }
      text += options.textOf(step.value);
      if (text.length >= maxChars) {
        truncated = true;
        break;
      }
    }
    return { ok: true, text, truncated };
  } catch (error) {
    if (timedOut) return { ok: false, reason: 'timeout', diagnostic: makeDiagnostic('TIMEOUT', 'draft', route) };
    if (cancelled || parent?.aborted === true) {
      return { ok: false, reason: 'cancelled', diagnostic: makeDiagnostic('CANCELLED', 'draft', route) };
    }
    return {
      ok: false,
      reason: 'stream-error',
      diagnostic: diagnosticOf(error, 'draft', route),
    };
  } finally {
    clearTimeout(timer);
    if (parent !== undefined) parent.removeEventListener('abort', onAbort);
    if (iterator !== undefined) closeSoon(iterator);
  }
}

function projectedStageDiagnostic(value: unknown): BoundedStageStreamDiagnostic | undefined {
  if (value === undefined) return undefined;
  const diagnostic = diagnosticOf(value, 'consume');
  return {
    code: diagnostic.code,
    ...(diagnostic.status === undefined ? {} : { status: diagnostic.status }),
  };
}

function stageFailure(
  reason: string,
  diagnostic?: BoundedStageStreamDiagnostic,
): BoundedStageStreamResult {
  return {
    ok: false,
    reason,
    ...(diagnostic === undefined ? {} : { diagnostic }),
  };
}

/**
 * Consume exactly one T1 protocol stream with the same bounded, fire-and-forget
 * cleanup contract as `consumeBoundedText`. It returns a success only after a
 * terminal `finish` chunk; protocol content failures remain distinguishable
 * from transport failures for breaker isolation.
 */
export async function consumeBoundedStageStream(
  options: BoundedStageStreamOptions,
): Promise<BoundedStageStreamResult> {
  const parent = options.signal;
  if (parent?.aborted === true) {
    return stageFailure('cancelled', { code: 'CANCELLED' });
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 2_147_483_647) : 1;
  const maxChars = Number.isSafeInteger(options.maxChars) && (options.maxChars ?? 0) > 0
    ? options.maxChars as number : 16_000;
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  let interruptResolve: ((reason: 'cancelled' | 'timeout') => void) | undefined;
  let interruptReason: 'cancelled' | 'timeout' | undefined;
  const interrupted = new Promise<'cancelled' | 'timeout'>((resolve) => {
    interruptResolve = resolve;
  });
  const interrupt = (reason: 'cancelled' | 'timeout'): void => {
    if (interruptReason !== undefined) return;
    interruptReason = reason;
    interruptResolve?.(reason);
  };
  const onAbort = (): void => {
    cancelled = true;
    controller.abort(parent?.reason);
    interrupt('cancelled');
  };
  if (parent !== undefined) parent.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('bounded stage stream timeout'));
    interrupt('timeout');
  }, timeoutMs);

  let iterator: AsyncIterator<unknown> | undefined;
  try {
    const stream = options.open(controller.signal);
    const candidate = (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator];
    if (typeof candidate !== 'function') {
      return stageFailure('stream-error', { code: 'STREAM_ERROR' });
    }
    iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
    let text = '';
    let usage: unknown;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (controller.signal.aborted) {
        if (timedOut) return stageFailure('timeout', { code: 'TIMEOUT' });
        if (cancelled) return stageFailure('cancelled', { code: 'CANCELLED' });
      }
      if (Date.now() >= deadline) {
        timedOut = true;
        controller.abort(new Error('bounded stage stream timeout'));
        interrupt('timeout');
      }
      const raced = await Promise.race([
        iterator.next().then(
          (value) => ({ kind: 'next' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        interrupted.then((reason) => ({ kind: 'interrupt' as const, reason })),
      ]);
      if (raced.kind === 'interrupt') {
        if (raced.reason === 'timeout') return stageFailure('timeout', { code: 'TIMEOUT' });
        return stageFailure('cancelled', { code: 'CANCELLED' });
      }
      if (raced.kind === 'error') {
        if (timedOut) return stageFailure('timeout', { code: 'TIMEOUT' });
        if (cancelled) return stageFailure('cancelled', { code: 'CANCELLED' });
        return stageFailure('stream-error', projectedStageDiagnostic(raced.error));
      }
      const step = raced.value;
      if (step.done === true) return stageFailure('finish-missing');
      const chunk = step.value;
      const type = ownData(chunk, 'type');
      if (type === 'text-delta') {
        const rawText = ownData(chunk, 'text');
        const rawDelta = ownData(chunk, 'delta');
        const delta = typeof rawText === 'string' ? rawText
          : typeof rawDelta === 'string' ? rawDelta : '';
        if (text.length + delta.length > maxChars) {
          return stageFailure('output-over-budget', { code: 'BUDGET_EXCEEDED' });
        }
        text += delta;
        continue;
      }
      if (type === 'usage') {
        const chunkUsage = ownData(chunk, 'usage');
        if (chunkUsage !== undefined) usage = chunkUsage;
        continue;
      }
      const block = ownData(chunk, 'block');
      if (type === 'tool-call' || type === 'tool-call-delta'
        || (type === 'block-start'
          && (ownData(chunk, 'blockType') === 'tool-call' || ownData(block, 'blockType') === 'tool-call'))) {
        return stageFailure('tool-call');
      }
      if (type === 'error') {
        return stageFailure(
          'stream-error',
          projectedStageDiagnostic(ownData(chunk, 'failure') ?? ownData(chunk, 'error')),
        );
      }
      if (type === 'aborted') return stageFailure('aborted', { code: 'CANCELLED' });
      if (type !== 'finish') continue;

      const finishUsage = ownData(chunk, 'usage');
      if (finishUsage !== undefined) usage = finishUsage;
      const finishReason = ownData(chunk, 'reason');
      const rawKind = ownData(finishReason, 'kind');
      const kind = typeof rawKind === 'string' && rawKind !== '' ? rawKind : 'unknown';
      if (kind !== 'stop') {
        const failure = ownData(finishReason, 'failure');
        const diagnostic = projectedStageDiagnostic(failure)
          ?? (kind === 'error' ? { code: 'STREAM_ERROR' }
            : kind === 'aborted' ? { code: 'CANCELLED' } : undefined);
        return stageFailure(`finish-${kind.replace(/[^a-z0-9-]/gi, '-')}`, diagnostic);
      }
      return usage === undefined
        ? { ok: true, text }
        : { ok: true, text, usage };
    }
  } catch (error) {
    if (timedOut) return stageFailure('timeout', { code: 'TIMEOUT' });
    if (cancelled || parent?.aborted === true) {
      return stageFailure('cancelled', { code: 'CANCELLED' });
    }
    return stageFailure('stream-error', projectedStageDiagnostic(error));
  } finally {
    clearTimeout(timer);
    if (parent !== undefined) parent.removeEventListener('abort', onAbort);
    if (iterator !== undefined) closeSoon(iterator);
  }
}
