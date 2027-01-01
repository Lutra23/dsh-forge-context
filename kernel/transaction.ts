/**
 * CC01 transaction: the single path from "the agent chose a range and wrote a
 * summary" to "a receipt that is true".
 *
 * Order of operations is the design's (§6.1 step 3-5), reordered only where
 * measurement demanded it:
 *
 *   1. Idempotence, resolved from the LOG, never from a cache. A replay returns
 *      the recorded outcome and writes nothing.
 *   2. Admission, which pre-checks cancellation. This is the only place
 *      "cancel before commit leaves zero writes" (A05) can be achieved: the
 *      engine's `current-turn` path never checks the signal, and by the time it
 *      could, `compaction/start` is already durable (CC01 §10.4).
 *   3. The official transaction, with the agent's summary offered to the one
 *      supported hook.
 *   4. The durability barrier, which the transaction does NOT include when
 *      reached through `compactRegion` (CC01 §4). `flush()` returning false
 *      means no persistence listener participated, so `committed` would be a
 *      lie.
 *
 * Failure reporting is evidence-based rather than inferred. When an error is
 * not recognised, this module does not guess a code: it reads whether the log
 * actually grew and lets that decide between "nothing happened" and "go
 * reconcile". The design forbids claiming a rollback that cannot be proven
 * (§6.3), and a wrong-but-confident code is worse than an admitted gap.
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { CompactionResult } from '@deepseek-ai/dsh-compaction-basic';
import { ForgeContextError, classifyKnownError } from './errors.js';
import type { ForgeContextErrorCode } from './errors.js';
import { admitCandidate } from './admission.js';
import type { CandidateSpan } from './admission.js';
import {
  classifyOperation,
  encodeLedgerPayload,
  hashRequest,
  readLedger,
} from './idempotence.js';
import type { CompactionRequest } from './idempotence.js';
import type { AuthoredSummary, ForgeCompactionEngine } from './engine.js';
// Export the testable writer through this artifact as well, so a host harness
// exercises one bundle's error classes rather than two independent copies.
export { writeRegionDirectly } from './direct-region-write.js';

/** Design §6.3. `prepared` never escapes this module — it is not an outcome. */
export type ReceiptStatus =
  | 'committed'
  | 'rejected'
  | 'cancelled-before-commit'
  | 'needs-reconciliation';

/** `unconfirmed` is not a pessimism knob; it means `flush()` returned false. */
export type DurabilityState = 'confirmed' | 'unconfirmed' | 'not-attempted';

export interface CompressionReceipt {
  readonly operationId: string;
  readonly requestHash: string;
  readonly candidateId: string;
  readonly snapshotId: string;
  /** Session seq before the attempt; also the cut for "what did this write?". */
  readonly beforeSeq: number;
  readonly afterSeq: number;
  readonly status: ReceiptStatus;
  readonly durability: DurabilityState;
  readonly compactionId?: string;
  readonly shadowedRange?: { readonly start: number; readonly end: number };
  readonly shadowedSeqs?: readonly number[];
  readonly shadowedTokenCount?: number;
  readonly error?: { readonly code: ForgeContextErrorCode; readonly message: string };
  /**
   * Present only when the failure could not be classified: how many events the
   * attempt actually landed. Reported rather than acted on, because an unknown
   * failure mode must not be downgraded on the strength of one observation.
   */
  readonly observedWrites?: number;
}

/** Collaborators, passed in so the transaction never re-resolves services. */
export interface TransactionDeps {
  readonly engine?: ForgeCompactionEngine;
  readonly sessions: { flush(session: Session): Promise<boolean> };
  /** T1 supplies an idle-reserved region writer; ledger and receipts stay here. */
  readonly writeRegion?: (
    session: Session,
    span: import('./admission.js').AdmittedSpan,
    authored: AuthoredSummary,
    signal?: AbortSignal,
  ) => CompactionResult | Promise<CompactionResult>;
}

/** A compaction request from the model-facing tool. */
export interface CompactionRequestInput {
  readonly operationId: string;
  readonly candidate: CandidateSpan;
  readonly summary: readonly unknown[];
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly usage: unknown;
  /** Plain text used for the request hash; must match `summary`. */
  readonly summaryText: string;
  readonly metadata?: Record<string, unknown>;
}

function eventsAfter(session: Session, seq: number): readonly SessionEvent[] {
  return session.snapshotEvents().filter((event) => event.seq >= seq);
}

function eventRecord(event: SessionEvent): Record<string, unknown> | null {
  const data = event.data;
  return typeof data === 'object' && data !== null && !Array.isArray(data)
    ? data as Record<string, unknown>
    : null;
}

function eventCompactionId(event: SessionEvent): string | undefined {
  const id = eventRecord(event)?.['compactionId'];
  return typeof id === 'string' ? id : undefined;
}

/**
 * The events attributable to ONE compaction attempt.
 *
 * `beforeSeq` only says where to start looking; it cannot distinguish this
 * attempt's writes from a user message or another plugin's event that landed
 * while the model was summarizing. The kernel always opens an attempt with
 * `compaction/start`, so the first such event after the cut is the identity
 * anchor; everything before it is unrelated traffic. When the start carries a
 * compactionId, summary/end events must match that id too.
 */
interface AttemptWindow {
  readonly raw: readonly SessionEvent[];
  readonly events: readonly SessionEvent[];
  readonly compactionId?: string;
  readonly startSeq: number | null;
  readonly summaries: readonly SessionEvent[];
  readonly end: SessionEvent | null;
}

function readAttemptWindow(events: readonly SessionEvent[]): AttemptWindow {
  const startIndex = events.findIndex((event) => event.type === 'compaction/start');
  if (startIndex < 0) {
    return { raw: events, events: [], startSeq: null, summaries: [], end: null };
  }
  const start = events[startIndex] as SessionEvent;
  const id = eventCompactionId(start);
  const afterStart = events.slice(startIndex);
  const summaries = afterStart.filter((event) =>
    event.type === 'compaction/summary' && (id === undefined || eventCompactionId(event) === id));
  const end = afterStart.find((event) =>
    event.type === 'compaction/end' && (id === undefined || eventCompactionId(event) === id)) ?? null;
  return {
    raw: events,
    events: [start, ...summaries, ...(end === null ? [] : [end])],
    ...(id === undefined ? {} : { compactionId: id }),
    startSeq: start.seq,
    summaries,
    end,
  };
}

function endedWithError(event: SessionEvent | null): boolean {
  return event !== null && eventRecord(event)?.['error'] !== undefined;
}

/** True when the attempt left a matched start/summary/end with no error on the end. */
function closedCleanly(attempt: AttemptWindow): boolean {
  return attempt.startSeq !== null
    && attempt.summaries.length > 0
    && attempt.end !== null
    && !endedWithError(attempt.end);
}

function lastAttemptSeq(attempt: AttemptWindow): number {
  return attempt.end?.seq
    ?? attempt.summaries[attempt.summaries.length - 1]?.seq
    ?? attempt.startSeq
    ?? -1;
}

/**
 * Commit one single-block compaction.
 *
 * Always resolves to a receipt that reflects what actually happened; it throws
 * only for a refusal made before any durable write, and even then only through
 * {@link ForgeContextError}. Indeterminate outcomes come back as
 * `needs-reconciliation` rather than as an exception, because the caller's next
 * move is to re-read the log, not to retry.
 */
export async function commitCompaction(
  deps: TransactionDeps,
  session: Session,
  input: CompactionRequestInput,
  signal?: AbortSignal,
): Promise<CompressionReceipt> {
  const request: CompactionRequest = {
    candidateId: input.candidate.candidateId,
    snapshotId: input.candidate.snapshotId,
    sourceSeqs: input.candidate.sourceSeqs,
    summary: input.summaryText,
  };
  const requestHash = hashRequest(request);

  // 1. Idempotence, rebuilt from the log so that an index loss cannot lose it.
  const ledger = readLedger(session.snapshotEvents());
  const state = classifyOperation(ledger, input.operationId, requestHash);
  const beforeSeq = session.seq;

  if (state.kind === 'replay') {
    let confirmed = false;
    try { confirmed = await deps.sessions.flush(session); } catch { /* retain uncertainty */ }
    return {
      operationId: input.operationId,
      requestHash,
      candidateId: request.candidateId,
      snapshotId: request.snapshotId,
      beforeSeq,
      afterSeq: session.seq,
      status: confirmed ? 'committed' : 'needs-reconciliation',
      durability: confirmed ? 'confirmed' : 'unconfirmed',
      compactionId: state.entry.compactionId,
    };
  }
  if (state.kind === 'conflict') {
    throw new ForgeContextError(
      'OPERATION_CONFLICT',
      'this operationId was already used for a different request',
      {
        nextAction: 'refresh-candidates',
        detail: {
          operationId: input.operationId,
          recordedHash: state.entry.requestHash,
          incomingHash: requestHash,
        },
      },
    );
  }

  // 2. Admission. Cancellation is checked here and nowhere earlier can help.
  let span;
  try {
    span = admitCandidate(session, input.candidate, signal);
  } catch (error) {
    // `throwIfAborted` rethrows the abort REASON, which may be any value at all
    // — an implementation probe caught a plain `Error` sailing through
    // `isAbortError`'s `name === 'AbortError'` test and surfacing unclassified.
    // The signal's own state is the fact; the thrown value's name is a guess.
    if (signal?.aborted === true) {
      throw new ForgeContextError('CANCELLED', 'compaction was cancelled before any durable write', {
        nextAction: 'report-to-user',
        cause: error,
      });
    }
    const known = classifyKnownError(error);
    if (known !== null) throw known;
    throw error;
  }

  // 3. The official transaction, with the agent's summary offered to the one
  //    supported hook. The offer is released in `finally` so a summary can
  //    never leak into an unrelated later compaction of this session.
  const authored: AuthoredSummary = {
    summary: input.summary,
    provider: input.provider,
    model: input.model,
    maxTokens: input.maxTokens,
    usage: input.usage,
    rawOutput: encodeLedgerPayload(input.operationId, requestHash, input.metadata),
  };
  let result: CompactionResult | null = null;
  let failure: unknown;
  try {
    if (deps.writeRegion !== undefined) {
      result = await deps.writeRegion(session, span, authored, signal);
    } else if (deps.engine !== undefined) {
      const release = deps.engine.offerAuthoredSummary(session, authored);
      try {
        result = await deps.engine.compactRegion(span.start, span.end, { session }, signal);
      } finally {
        release();
      }
    } else {
      throw new ForgeContextError('ENGINE_UNAVAILABLE', 'no region writer or compaction engine was supplied', {
        nextAction: 'report-to-user',
      });
    }
  } catch (error) {
    failure = error;
  }

  const rawWritten = eventsAfter(session, beforeSeq);
  const attempt = readAttemptWindow(rawWritten);
  const attemptAfterSeq = attempt.startSeq === null ? beforeSeq : lastAttemptSeq(attempt);

  if (failure !== undefined) {
    // Same reasoning as the admission path: an aborted signal is a fact, while
    // the thrown value's name is a guess. Zero writes still has to be proven by
    // the log, because the engine may have written `compaction/start` before it
    // ever looked at the signal.
    const known = signal?.aborted === true
      ? new ForgeContextError('CANCELLED', 'compaction was cancelled', {
          nextAction: 'report-to-user',
          cause: failure,
        })
      : classifyKnownError(failure);
    // A refusal can be proven failed WITHOUT being "zero events": the kernel
    // writes compaction/start before summarize, and writes compaction/end with
    // an error on a clean refusal. The old `written.length===0` test therefore
    // called every real NO_GAIN/CANCELLED a reconciliation case. What matters
    // is whether THIS attempt produced a summary or a clean close.
    const noSummary = attempt.summaries.length === 0;
    const closedRefusal = attempt.startSeq === null
      || (attempt.end !== null && endedWithError(attempt.end));
    if (known !== null && known.code !== 'NEEDS_RECONCILIATION' && noSummary && closedRefusal) {
      return {
        operationId: input.operationId,
        requestHash,
        candidateId: request.candidateId,
        snapshotId: request.snapshotId,
        beforeSeq,
        afterSeq: attemptAfterSeq,
        status: known.code === 'CANCELLED' ? 'cancelled-before-commit' : 'rejected',
        durability: 'not-attempted',
        error: { code: known.code, message: known.message },
      };
    }
    // Anything else is indeterminate BY OBSERVATION, not by assumption.
    return {
      operationId: input.operationId,
      requestHash,
      candidateId: request.candidateId,
      snapshotId: request.snapshotId,
      beforeSeq,
      afterSeq: attemptAfterSeq,
      status: 'needs-reconciliation',
      durability: 'not-attempted',
      ...(attempt.compactionId === undefined ? {} : { compactionId: attempt.compactionId }),
      error: {
        code: known === null ? 'NEEDS_RECONCILIATION' : known.code,
        message: failure instanceof Error ? failure.message : String(failure),
      },
      // An unclassified failure stays `needs-reconciliation` on purpose: an
      // unknown failure mode must not be downgraded to "rejected" on the
      // strength of an observation that might not generalise. But the A04 sweep
      // showed a provably-untouched log being reported as needing reconciliation
      // with no hint of that fact, which sends the reader to reconcile a log
      // that never moved. Observing it costs nothing and makes the check cheap.
      ...(known === null ? { observedWrites: rawWritten.length } : {}),
    };
  }

  // 4. The durability barrier. Measured in CC01 §10.3: `flush()` returns whether
  //    a persistence listener participated. `false` means in-memory only, so
  //    reporting `committed` would be a claim the log cannot back.
  let durability: DurabilityState = 'not-attempted';
  let flushFailure: unknown;
  try {
    const participated = await deps.sessions.flush(session);
    durability = participated ? 'confirmed' : 'unconfirmed';
  } catch (error) {
    flushFailure = error;
    durability = 'unconfirmed';
  }

  const compactionId = attempt.compactionId;
  const clean = closedCleanly(attempt);
  // The kernel guards this same case with "compaction committed without a
  // result". Reaching it means the contract broke, so it is not provable and
  // must not be reported as success.
  if (result === null) {
    return {
      operationId: input.operationId,
      requestHash,
      candidateId: request.candidateId,
      snapshotId: request.snapshotId,
      beforeSeq,
      afterSeq: attemptAfterSeq,
      status: 'needs-reconciliation',
      durability: 'not-attempted',
      ...(compactionId === undefined ? {} : { compactionId }),
      error: { code: 'NEEDS_RECONCILIATION', message: 'the transaction resolved without a result' },
    };
  }
  const reconciled = flushFailure !== undefined || durability !== 'confirmed' || !clean;

  return {
    operationId: input.operationId,
    requestHash,
    candidateId: request.candidateId,
    snapshotId: request.snapshotId,
    beforeSeq,
    afterSeq: attemptAfterSeq,
    status: reconciled ? 'needs-reconciliation' : 'committed',
    durability,
    ...(compactionId === undefined ? {} : { compactionId }),
    shadowedRange: result.shadowedRange,
    shadowedSeqs: result.shadowedSeqs,
    shadowedTokenCount: result.shadowedTokenCount,
    ...(reconciled
      ? {
          error: {
            code: 'NEEDS_RECONCILIATION' as ForgeContextErrorCode,
            message:
              flushFailure !== undefined
                ? `durability barrier failed: ${flushFailure instanceof Error ? flushFailure.message : String(flushFailure)}`
                : durability === 'unconfirmed'
                  ? 'no persistence listener participated in session/flush'
                  : 'the compaction did not close cleanly',
          },
        }
      : {}),
  };
}
