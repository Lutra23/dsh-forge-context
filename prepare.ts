/**
 * Pure prepare/submit boundary for both tiers.
 *
 * This module owns no cache and no model: it turns a selected span into a
 * priced CompactionRequestInput and submits it through the idempotent
 * transaction. Keeping it separate lets `synthesize.ts` orchestrate optional
 * background enrichment without importing the public facade (and without a
 * facade <-> synthesizer cycle).
 */
import type { Session } from '@deepseek-ai/dsh-session';
import { admitCandidate, type CandidateSpan } from './kernel/admission.js';
import {
  commitCompaction,
  writeRegionDirectly,
  type CompactionRequestInput,
  type TransactionDeps,
} from './kernel/transaction.js';
import { readLedger } from './kernel/idempotence.js';
import { selectSpan, candidateIdentity } from './candidates.js';
import { assertUnpinned } from './pins.js';
import { RETIRED_PLACEHOLDER_KINDS } from './state/protection.js';
import { surfaceHashOf } from './state/snapshot.js';
import { ForgeContextError } from './kernel/errors.js';
import { extractFacts, type SpanFacts } from './facts.js';
import { stageT1, stageT2, render, type Stage, type Review } from './stages.js';
import { assistantFallbackNote, buildT1Transcript } from './transcript.js';

export interface PrepareOptions {
  operationId: string;
  tier: 'T1' | 'T2';
  seqs?: readonly number[];
  /** Supply the host token meter, with the same convention for both sides. */
  count: (content: readonly unknown[]) => number;
  review?: (facts: SpanFacts, transcript?: string) => Promise<Review>;
  /** Agent-authored summary text when autoDraft is disabled. */
  authoredNote?: string;
  /** Inherited or span openIssues explicitly retired in T2 compaction. */
  supersededOpenIssues?: readonly string[];
}

export type PreparedCompaction = Awaited<ReturnType<typeof prepare>>;

function collectUserConstraints(session: Session, uptoSeq: number): {seq:number;text:string}[] {
  const source = session as unknown as { snapshotEvents?: () => unknown };
  if (typeof source.snapshotEvents !== 'function') return [];
  let events: unknown;
  try { events = source.snapshotEvents(); } catch { return []; }
  if (!Array.isArray(events)) return [];
  const users: {seq:number;text:string}[] = [];
  for (const raw of events) {
    const e = raw as Record<string, any>;
    if (!e || typeof e.seq !== 'number' || e.seq > uptoSeq || e.type !== 'user/message') continue;
    const data = e.data as Record<string, any> | undefined;
    if (data?.source?.kind !== 'user') continue;
    const msg = data.message ?? data;
    const content = Array.isArray(msg.content) ? msg.content : [];
    const text = content.filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text as string).join('\n').trim();
    if (text) users.push({ seq: e.seq, text });
  }
  return users.slice(-2);
}

export async function prepare(session: Session, opts: PrepareOptions, signal?: AbortSignal) {
  const surface = surfaceHashOf(session);
  const seqs = opts.seqs ?? selectSpan(session, opts.tier);
  const candidate: CandidateSpan = {
    candidateId: candidateIdentity(opts.tier, seqs),
    snapshotId: surface,
    sourceSeqs: [...seqs],
  };
  admitCandidate(session, candidate, signal);
  assertUnpinned(session, seqs);
  const inheritedBlocks = new Set<number>();
  let parents: Map<string, { stage?: Stage; legacySummarySeq?: number; blocks: number[] }> | undefined;
  const stages: Stage[] = [];
  let raw: number[] = [];
  let sourceTokens = 0;
  const drain = async () => {
    if (!raw.length) return;
    const chunk = raw;
    const facts = extractFacts(session, chunk);
    raw = [];
    const constraints = collectUserConstraints(session, chunk.at(-1) ?? 0);
    if (constraints.length > 0) facts.constraints = constraints;
    const transcript = opts.review ? buildT1Transcript(session, chunk, 60_000).text : undefined;
    const review = opts.authoredNote ? { note: opts.authoredNote } : opts.review ? await opts.review(facts, transcript) : {};
    const fallback = review.note?.trim() ? undefined : assistantFallbackNote(session, chunk);
    stages.push(stageT1(facts, review, fallback));
  };
  for (const seq of candidate.sourceSeqs) {
    const event = session.eventAt(seq)!;
    const data = event.data as Record<string, any>;
    const msg = data.message ?? data;
    sourceTokens += opts.count(msg.content ?? []);
    if (event.type !== 'user/message' || data.source?.kind !== 'compact-checkpoint') {
      raw.push(seq);
      continue;
    }
    if (opts.tier === 'T1') throw new Error('T1 cannot replace a prior checkpoint');
    if (!parents) {
      parents = new Map();
      for (const entries of readLedger(session.snapshotEvents()).values()) {
        for (const entry of entries) {
          const stage = entry.metadata?.v2 as Stage | undefined;
          const blocks = entry.metadata?.summaryBlock
            ? [entry.summarySeq]
            : Array.isArray(entry.metadata?.inheritedBlockSeqs)
              ? entry.metadata.inheritedBlockSeqs.filter(Number.isSafeInteger)
              : [];
          if (stage) parents.set(entry.compactionId, { stage, blocks });
          else if (entry.metadata?.summaryBlock) parents.set(entry.compactionId, { legacySummarySeq: entry.summarySeq, blocks });
        }
      }
    }
    const parent = parents.get(data.source.compactionId);
    if (!parent) throw new Error(`Unknown checkpoint #${seq}; leaving history untouched`);
    await drain();
    for (const blockSeq of parent.blocks) inheritedBlocks.add(blockSeq);
    if (parent.stage) stages.push(parent.stage);
    else {
      const original = msg.content
        .map((b: { type: string; text?: string }) => {
          if (b.type !== 'text' || typeof b.text !== 'string') throw new Error(`Non-text V1 checkpoint #${seq}`);
          return b.text;
        })
        .join('\n');
      stages.push(stageT1({ items: [] }, { note: `V1 历史记录 sb:${parent.legacySummarySeq}\n${original}` }));
    }
  }
  await drain();
  signal?.throwIfAborted();
  const stage = opts.tier === 'T2' ? stageT2(stages, opts.supersededOpenIssues) : stages[0]!;
  const summaryText = render(stage);
  const summary = [{ type: 'text', text: summaryText }];
  if (opts.count(summary) >= sourceTokens) {
    throw new ForgeContextError('NO_GAIN', '摘要不比所选上下文短，未写入任何事件。', { nextAction: 'revise-summary' });
  }
  const request: CompactionRequestInput = {
    operationId: opts.operationId,
    candidate,
    summary,
    summaryText,
    provider: 'forge-context',
    model: opts.tier,
    maxTokens: 0,
    usage: {},
    metadata: {
      v2: stage,
      candidate,
      ...(inheritedBlocks.size ? { inheritedBlockSeqs: [...inheritedBlocks] } : {}),
    },
  };
  return { sessionId: session.id, request, sourceTokens };
}

/**
 * Resolve `seqs` across benign 1-for-1 in-place plugin snapshot retirements
 * (`memo-recall-retired`, `forge-context-retired`, `forge-task-context-retired`).
 *
 * A held or prewarmed span prepared before a plugin retires its own live
 * snapshot loses the original seq when the plugin appends a single-node
 * replacement (`surfaceOp: { op: 'replace', startSeq === endSeq }`).
 * Multi-node replacements (e.g. `compact-checkpoint`, `exchange-cleanup`),
 * removals, or non-retired sources are never followed so genuine conflicts
 * still refuse with `SPAN_SHADOWED`.
 */
export function rebaseRetiredSeqs(session: Session, seqs: readonly number[]): number[] | null {
  if (seqs.length === 0) return null;
  const surfaceSet = new Set(session.surface.nodes);
  let minMissing = Infinity;
  for (const seq of seqs) {
    if (!surfaceSet.has(seq) && seq < minMissing) minMissing = seq;
  }
  if (minMissing === Infinity) return [...seqs];

  const replacedBy = new Map<number, number>();
  for (const ev of session.snapshotEvents()) {
    if (ev.seq <= minMissing || ev.type !== 'user/message') continue;
    const op = (ev as { surfaceOp?: unknown }).surfaceOp;
    if (!op || typeof op !== 'object') continue;
    const rec = op as { op?: unknown; startSeq?: unknown; endSeq?: unknown };
    if (rec.op !== 'replace' || typeof rec.startSeq !== 'number' || rec.startSeq !== rec.endSeq) continue;
    const data = ev.data as Record<string, unknown> | undefined;
    const source = data && typeof data === 'object' ? (data['source'] as Record<string, unknown> | undefined) : undefined;
    const kind = source && typeof source === 'object' ? source['kind'] : undefined;
    if (typeof kind !== 'string' || !RETIRED_PLACEHOLDER_KINDS.has(kind)) continue;
    replacedBy.set(rec.startSeq, ev.seq);
  }

  const mapped: number[] = [];
  const seen = new Set<number>();
  for (const seq of seqs) {
    let cur = seq;
    const visited = new Set<number>([cur]);
    while (!surfaceSet.has(cur)) {
      const next = replacedBy.get(cur);
      if (next === undefined || visited.has(next)) return null;
      visited.add(next);
      cur = next;
    }
    if (seen.has(cur)) return null;
    seen.add(cur);
    mapped.push(cur);
  }
  return mapped;
}

/**
 * Rebase a prepared compaction onto live surface seqs after 1-for-1 plugin
 * snapshot retirements, preserving the pre-synthesized summary without
 * re-running the sidecar model. Returns `prepared` unchanged when no seq moved,
 * or `null` when any seq was genuinely shadowed or removed.
 */
export function rebasePrepared(
  session: Session,
  prepared: PreparedCompaction,
  count: PrepareOptions['count'],
): PreparedCompaction | null {
  const original = prepared.request.candidate.sourceSeqs;
  const mapped = rebaseRetiredSeqs(session, original);
  if (mapped === null) return null;
  if (mapped.length === original.length && mapped.every((seq, i) => seq === original[i])) return prepared;
  let sourceTokens = 0;
  for (const seq of mapped) {
    const event = session.eventAt(seq);
    if (!event) return null;
    const data = event.data as Record<string, any>;
    const msg = data?.message ?? data;
    sourceTokens += count(msg?.content ?? []);
  }
  const priorV2 = prepared.request.metadata?.['v2'] as Stage | undefined;
  const tier: 'T1' | 'T2' = priorV2?.tier ?? (prepared.request.model === 'T2' ? 'T2' : 'T1');
  const candidate: CandidateSpan = {
    candidateId: candidateIdentity(tier, mapped),
    snapshotId: surfaceHashOf(session),
    sourceSeqs: mapped,
  };
  let v2 = priorV2;
  if (v2 !== undefined && Array.isArray(v2.sourceSeqs)) {
    const replacement = new Map(original.map((seq, index) => [seq, mapped[index]!]));
    const remapped = v2.sourceSeqs.map((seq) => replacement.get(seq) ?? seq);
    const descending = v2.sourceSeqs.length > 1 && v2.sourceSeqs[0]! > v2.sourceSeqs.at(-1)!;
    v2 = {
      ...v2,
      sourceSeqs: [...new Set(remapped)].sort(descending ? (a, b) => b - a : (a, b) => a - b),
    };
  }
  return {
    sessionId: prepared.sessionId,
    sourceTokens,
    request: {
      ...prepared.request,
      candidate,
      metadata: {
        ...(prepared.request.metadata ?? {}),
        candidate,
        ...(v2 === undefined ? {} : { v2 }),
      },
    },
  };
}

export interface SubmitOptions {
  /**
   * Permit messages to be appended AFTER the prepared span between preparation
   * and submission. The original slice must still be contiguous, unpinned,
   * tool-pair balanced and unshadowed; only the tail may have grown.
   */
  readonly allowTailAppend?: boolean;
}

/** The caller owns the host idle reservation and real flush service. Replays go through the same persisted ledger. */
export function submit(
  session: Session,
  prepared: PreparedCompaction,
  sessions: TransactionDeps['sessions'],
  signal?: AbortSignal,
  writeMode: import('./kernel/direct-region-write.js').DirectRegionWriteMode = { kind: 'idle' },
  options?: SubmitOptions,
) {
  const { request, sourceTokens } = prepared;
  if (session.id !== prepared.sessionId) throw new Error('Checkpoint prepared for a different session');
  return commitCompaction(
    {
      sessions,
      writeRegion: (s, span, authored, sig) =>
        writeRegionDirectly(
          s,
          {
            ...authored,
            writeMode,
            text: request.summaryText,
            start: span.start,
            end: span.end,
            shadowedSeqs: span.sourceSeqs,
            shadowedTokenCount: sourceTokens,
            revalidate() {
              assertUnpinned(s, span.sourceSeqs);
              if (options?.allowTailAppend !== true) {
                if (surfaceHashOf(s) !== request.candidate.snapshotId) {
                  throw new ForgeContextError('STALE_SNAPSHOT', 'Surface changed since preparation', {
                    nextAction: 'refresh-candidates',
                  });
                }
                return;
              }
              // Tail append: the original slice must still be a contiguous,
              // admitted span; a new snapshot id is expected and safe.
              admitCandidate(s, { ...request.candidate, snapshotId: surfaceHashOf(s) }, sig);
            },
          },
          sig,
        ),
    },
    session,
    request,
    signal,
  );
}
