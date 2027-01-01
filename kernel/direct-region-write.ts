/**
 * T1's selected-region writer, called inside the host's idle maintenance
 * reservation or its current-turn pre-step boundary. The shared transaction
 * owns operation-id replay, the rawOutput ledger and flush receipts. This module
 * owns the synchronous log lock, owner validation and selected surface replace.
 */
import { randomUUID } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
import { admitCandidate } from './admission.js';
import { ForgeContextError } from './errors.js';

export type DirectRegionWriteMode =
  | { readonly kind: 'idle' }
  | { readonly kind: 'current-turn-tail'; readonly turn: number };

export interface DirectRegionWriteInput {
  readonly start: number;
  readonly end: number;
  readonly shadowedSeqs: readonly number[];
  readonly shadowedTokenCount: number;
  readonly summary: readonly unknown[];
  readonly text: string;
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly usage: unknown;
  readonly rawOutput?: readonly { readonly type: 'text'; readonly text: string }[] | string;
  /** Caller rechecks mutable pins and the qualified mark immediately before IO. */
  readonly revalidate?: () => void;
  /** Omission retains the idle reservation contract; in-turn writes must end at the live tail. */
  readonly writeMode?: DirectRegionWriteMode;
}

export interface DirectRegionWriteResult {
  readonly compactionId: string;
  readonly startSeq: number;
  readonly summarySeq: number;
  readonly replaceSeq: number;
  readonly endSeq: number;
  readonly shadowedRange: { readonly start: number; readonly end: number };
  readonly shadowedSeqs: readonly number[];
  readonly shadowedTokenCount: number;
}

function record(data: unknown): Record<string, unknown> {
  return typeof data === 'object' && data !== null ? data as Record<string, unknown> : {};
}

function rawOutputBlocks(raw: DirectRegionWriteInput['rawOutput']): readonly unknown[] | undefined {
  if (typeof raw === 'string') return [{ type: 'text', text: raw }];
  return Array.isArray(raw) ? raw : undefined;
}

/** Log-recorded exclusion and actual turn ownership; no process-local lock. */
function assertWriteLog(session: Session, mode: DirectRegionWriteMode, ownId?: string): number | null {
  const starts = new Set<string>();
  let openTurn: number | null = null;
  for (const event of session.snapshotEvents()) {
    // A seed boundary expires only inherited compaction locks, not turn ownership.
    if (event.type === 'session/end-seed') starts.clear();
    if (event.type === 'turn/start') {
      const turn = record(event.data)['turn'];
      if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 1) {
        throw new ForgeContextError('BUSY', 'region write cannot resolve the open turn owner', {
          nextAction: 'wait-for-idle',
        });
      }
      openTurn = turn;
    }
    if (event.type === 'turn/end') openTurn = null;
    const id = record(event.data)['compactionId'];
    if (typeof id !== 'string') continue;
    if (event.type === 'compaction/start') starts.add(id);
    if (event.type === 'compaction/end') starts.delete(id);
  }
  if ([...starts].some(id => id !== ownId)) {
    throw new ForgeContextError('BUSY', 'region write requires no other active compaction', {
      nextAction: 'wait-for-idle',
    });
  }
  if (mode.kind === 'idle') {
    if (openTurn !== null) {
      throw new ForgeContextError('BUSY', 'idle region write requires no open turn', {
        nextAction: 'wait-for-idle',
      });
    }
    return null;
  }
  if (openTurn === null || openTurn !== mode.turn) {
    throw new ForgeContextError('BUSY', 'current-turn tail write owner does not match the open turn', {
      nextAction: 'wait-for-idle',
    });
  }
  return openTurn;
}

export function writeRegionDirectly(
  session: Session,
  input: DirectRegionWriteInput,
  signal?: AbortSignal,
): DirectRegionWriteResult {
  // Capture the requested owner once: callbacks cannot retarget an open bracket.
  const mode: DirectRegionWriteMode = input.writeMode === undefined || input.writeMode.kind === 'idle'
    ? { kind: 'idle' }
    : { kind: 'current-turn-tail', turn: input.writeMode.turn };
  if (mode.kind === 'current-turn-tail' && (!Number.isSafeInteger(mode.turn) || mode.turn < 1)) {
    throw new ForgeContextError('INVALID_SPAN', 'current-turn tail write requires a valid turn owner', {
      nextAction: 'refresh-candidates',
    });
  }
  const checkTarget = (ownId?: string): number | null => {
    signal?.throwIfAborted();
    input.revalidate?.();
    // Revalidation may publish events; read owner, tail and pairing after it.
    const owner = assertWriteLog(session, mode, ownId);
    if (mode.kind === 'current-turn-tail' && input.end !== session.surface.nodes.at(-1)) {
      throw new ForgeContextError('INVALID_SPAN', 'current-turn region write must end at the current surface tail', {
        nextAction: 'refresh-candidates',
      });
    }
    const span = admitCandidate(session, {
      candidateId: 'direct-region', snapshotId: 'direct-region', sourceSeqs: input.shadowedSeqs,
    }, signal);
    if (span.start !== input.start || span.end !== input.end) {
      throw new ForgeContextError('INVALID_SPAN', 'replace bounds differ from the admitted surface slice', {
        nextAction: 'refresh-candidates',
      });
    }
    return owner;
  };
  const owner = checkTarget();
  if (input.text.trim().length === 0 || input.summary.length === 0) {
    throw new ForgeContextError('INVALID_SUMMARY', 'direct checkpoint must not be empty', {
      nextAction: 'revise-summary',
    });
  }

  const compactionId = randomUUID();
  const rawOutput = rawOutputBlocks(input.rawOutput);
  const lifecycle = { compactionId, turn: owner };
  const startEvent = session.append('compaction/start', lifecycle);
  let closing = false;
  let stage = 'summary';
  try {
    const summaryEvent = session.append('compaction/summary', {
      compactionId,
      summary: input.summary,
      ...(rawOutput === undefined ? {} : { rawOutput }),
      shadowedRange: { start: input.start, end: input.end },
      shadowedSeqs: [...input.shadowedSeqs],
      shadowedTokenCount: input.shadowedTokenCount,
      provider: input.provider, model: input.model, maxTokens: input.maxTokens, usage: input.usage,
    });
    // Synchronous observers can change pins or the surface; no stale tail license.
    checkTarget(compactionId);
    const before = [...session.surface.nodes];
    const first = before.indexOf(input.start);
    const last = before.indexOf(input.end);
    stage = 'replace';
    const replaceEvent = session.append('user/message', {
      id: randomUUID(), role: 'user',
      source: { kind: 'compact-checkpoint', compactionId },
      content: [{ type: 'text', text: input.text }],
    }, {
      surfaceOp: { op: 'replace', startSeq: input.start, endSeq: input.end },
      sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...input.shadowedSeqs],
    });
    const expected = [...before.slice(0, first), replaceEvent.seq, ...before.slice(last + 1)];
    const actual = session.surface.nodes;
    if (actual.length !== expected.length || actual.some((seq, i) => seq !== expected[i])) {
      throw new ForgeContextError('NEEDS_RECONCILIATION', 'replacement surface does not match the selected positional slice', {
        nextAction: 're-observe-log',
      });
    }
    stage = 'close';
    closing = true;
    const endEvent = session.append('compaction/end', lifecycle);
    return {
      compactionId, startSeq: startEvent.seq, summarySeq: summaryEvent.seq,
      replaceSeq: replaceEvent.seq, endSeq: endEvent.seq,
      shadowedRange: { start: input.start, end: input.end },
      shadowedSeqs: [...input.shadowedSeqs], shadowedTokenCount: input.shadowedTokenCount,
    };
  } catch (error) {
    // Exactly one close attempt with the original owner. An external turn event
    // crossing this log lock is itself invalid; changing owner cannot repair it.
    if (!closing) {
      closing = true;
      try {
        session.append('compaction/end', {
          ...lifecycle, error: { stage, message: error instanceof Error ? error.message : String(error) },
        });
      } catch { /* preserve the original failure and the unmatched start */ }
    }
    throw error;
  }
}
