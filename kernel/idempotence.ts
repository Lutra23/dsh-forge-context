/**
 * CC01 idempotence: the `operationId` x `requestHash` ledger.
 *
 * This is the ONE piece of durable semantics the kernel does not provide. Its
 * engine has no notion of an operation id; every commit is a fresh
 * `CompactionId`. The design asks instead that a repeated `operationId` with
 * the same `requestHash` be idempotent, and that the same id with a DIFFERENT
 * request be refused (§6.3).
 *
 * Where the ledger lives is not a free choice:
 *
 *   * `compaction/start`, `compaction/summary` and `compaction/end` are a fixed
 *     event vocabulary — the design forbids adding a `forge-context/*` type,
 *     and CC00 confirmed no plugin namespace exists among the 58 known types.
 *   * `summarize()` output is spread into the committed `compaction/summary`
 *     event, and `rawOutput` is the only field the kernel passes through
 *     untouched (CC00 §7). CC01 §10.7 confirmed on a real event that `rawOutput`
 *     is present in the persisted `data`.
 *
 * So the ledger rides `rawOutput`, which makes it rebuildable from the log
 * alone — exactly what §6.3 requires: receipts are reconstructed from verified
 * log metadata, and any index is a cache that may be dropped.
 *
 * A subtlety that decides correctness: only a compaction whose `compaction/end`
 * carries NO `error` counts as committed. A failed attempt also appends a
 * `compaction/summary` before failing (measured in CC01 §10.5), so counting
 * every summary event would let a failed attempt permanently block its own
 * retry under the same operation id.
 */

import { createHash } from 'node:crypto';
import type { SessionEvent } from '@deepseek-ai/dsh-session';

/** Marker so a foreign `rawOutput` is never mistaken for this ledger. */
const LEDGER_MARKER = 'forge-context/ledger@1';

/** The fields that define a compaction request for idempotence purposes. */
export interface CompactionRequest {
  readonly candidateId: string;
  readonly snapshotId: string;
  readonly sourceSeqs: readonly number[];
  /** The summary text; a different summary under the same id must conflict. */
  readonly summary: string;
}

/** One committed compaction, as recovered from the log. */
export interface LedgerEntry {
  readonly operationId: string;
  readonly requestHash: string;
  readonly compactionId: string;
  readonly summarySeq: number;
  readonly metadata?: Record<string, unknown>;
}

/** What to do with an incoming (operationId, requestHash) pair. */
export type OperationState =
  | { readonly kind: 'fresh' }
  | { readonly kind: 'replay'; readonly entry: LedgerEntry }
  | { readonly kind: 'conflict'; readonly entry: LedgerEntry };

/** Stable content hash of a request. Field order is fixed here, not by callers. */
export function hashRequest(request: CompactionRequest): string {
  const canonical = JSON.stringify([
    request.candidateId,
    request.snapshotId,
    [...request.sourceSeqs],
    request.summary,
  ]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface LedgerTextBlock {
  readonly type: 'text';
  readonly text: string;
}

/** The exact ContentBlock[] to return as `summarize().rawOutput` (DSH 0.3.0 contract). */
export function encodeLedgerPayload(operationId: string, requestHash: string, metadata?: Record<string, unknown>): readonly LedgerTextBlock[] {
  return [{ type: 'text', text: JSON.stringify({ marker: LEDGER_MARKER, operationId, requestHash, metadata }) }];
}

/** Read the ledger payload from either the 0.3.0 ContentBlock[] or a legacy string. */
function ledgerText(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  let text = '';
  for (const block of raw) {
    if (!isRecord(block) || block['type'] !== 'text' || typeof block['text'] !== 'string') return undefined;
    text += block['text'];
  }
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recover the ledger from the session log.
 *
 * Defensive by construction: `rawOutput` normally holds the language model's
 * raw text, so most events will not parse, and a parse failure is an ordinary
 * outcome rather than an error. Nothing here throws.
 */
export function readLedger(events: readonly SessionEvent[]): Map<string, LedgerEntry[]> {
  // A compactionId only counts once its end event proves a clean close.
  const aborted = new Set<string>();
  const committed = new Set<string>();
  for (const event of events) {
    if (event.type !== 'compaction/end') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const id = data['compactionId'];
    if (typeof id !== 'string') continue;
    if (data['error'] === undefined) committed.add(id);
    else aborted.add(id);
  }

  const ledger = new Map<string, LedgerEntry[]>();
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const compactionId = data['compactionId'];
    const raw = ledgerText(data['rawOutput']);
    if (typeof compactionId !== 'string' || raw === undefined) continue;
    // An attempt that never closed cleanly must not reserve its operation id.
    if (!committed.has(compactionId) || aborted.has(compactionId)) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed['marker'] !== LEDGER_MARKER) continue;
    const operationId = parsed['operationId'];
    const requestHash = parsed['requestHash'];
    if (typeof operationId !== 'string' || typeof requestHash !== 'string') continue;

    const entry: LedgerEntry = { operationId, requestHash, compactionId, summarySeq: event.seq,
      ...(isRecord(parsed['metadata']) ? { metadata: parsed['metadata'] } : {}) };
    const existing = ledger.get(operationId);
    if (existing === undefined) ledger.set(operationId, [entry]);
    else existing.push(entry);
  }
  return ledger;
}

/**
 * Decide how to treat an incoming request.
 *
 * Same id and same hash replays the recorded outcome; same id with any other
 * hash is refused rather than silently re-executed, because the caller believes
 * it is retrying something that already happened differently.
 */
export function classifyOperation(
  ledger: ReadonlyMap<string, readonly LedgerEntry[]>,
  operationId: string,
  requestHash: string,
): OperationState {
  const entries = ledger.get(operationId);
  if (entries === undefined || entries.length === 0) return { kind: 'fresh' };
  const exact = entries.find((entry) => entry.requestHash === requestHash);
  if (exact !== undefined) return { kind: 'replay', entry: exact };
  // `entries` is non-empty here, so the first element exists.
  return { kind: 'conflict', entry: entries[0] as LedgerEntry };
}
