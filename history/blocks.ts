/**
 * CC03: the block index — every readable unit of a session, addressed stably.
 *
 * THE ONE DECISION THAT MATTERS: the index is built from
 * `session.snapshotEvents()` (the append-only LOG), never from
 * `session.surface.nodes` (what the model can currently see).
 *
 * Those two diverge exactly when compaction runs, which is the only time this
 * package is interesting. CC01 measured the split directly: after a commit the
 * surface drops the originals and shows the framed summary, while the log keeps
 * every shadowed event. An index built from the surface would therefore lose
 * the originals at the precise moment the user is most likely to ask for them —
 * and it would lose them silently, reporting "no such block" instead of "this
 * was compacted". Blueprint §5: "摘要、原文、父子关系和身份从日志恢复；索引删
 * 除或插件重启不能使原文失去入口."
 *
 * Consequences that follow from that:
 *
 *   * `onSurface` is a REPORTED PROPERTY of a block, not a filter on the index.
 *     A caller can ask for a block that is currently hidden and get its text.
 *   * `shadowedBy` is derived from the `shadowedSeqs` the host itself published
 *     on `compaction/summary` — measured on real logs, not from a heuristic
 *     that guesses which summary "looks like" it covers this block.
 *   * Block ids are `b:<seq>`, derived from the host's own dense sequence. A
 *     synthetic counter would renumber on rebuild and break every cursor a
 *     caller is holding across a reload.
 *
 * Multi-level summaries: measured on real logs, a later compaction does NOT
 * shadow the earlier `compaction/summary` event. It shadows the earlier
 * REPLACEMENT `user/message`, whose seq sits at the start of the new range
 * (e.g. summary@466 shadows [9..458]; summary@1550 shadows [467..1541]). So the
 * chain is expressed through the replacement block, and walking `shadowedSeqs`
 * downward always terminates at real originals — there is no summary→summary
 * edge to guard against.
 */

import { createHash } from 'node:crypto';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { surfaceHashOf } from '../state/snapshot.js';
import { extractContent, type AttachmentRef, type TextPart } from './text.js';

/** What a block is, from the reader's point of view. */
export type BlockKind =
  | 'system'
  | 'developer'
  | 'user'
  | 'assistant'
  | 'tool-call'
  | 'tool-result'
  | 'summary'
  | 'notice';

/** Where a block's prose originally came from; survives compaction. */
export interface SourceRef {
  /** The durable event seq. Identity is never positional. */
  readonly seq: number;
  readonly type: string;
  readonly time: number | null;
  readonly turn: number | null;
  readonly step: number | null;
  /** `model:<provider>/<model>` for model output, `tool:<name>` for tool output. */
  readonly producer: string | null;
}

export interface Block {
  /** `b:<seq>` — stable across rebuilds because the host's seq is dense. */
  readonly blockId: string;
  readonly seq: number;
  readonly kind: BlockKind;
  readonly sourceRef: SourceRef;
  /** Prose only. Tool arguments and provider metadata are NOT folded in. */
  readonly text: string;
  readonly parts: readonly TextPart[];
  readonly attachments: readonly AttachmentRef[];
  readonly blockTypes: Readonly<Record<string, number>>;
  readonly chars: number;
  /** Currently visible to the model. Reported, never used to filter. */
  readonly onSurface: boolean;
  /** Seq of the `compaction/summary` that shadowed this block, if any. */
  readonly shadowedBy: number | null;
  /** For a summary block: the originals it shadowed, as published by the host. */
  readonly shadowedSeqs: readonly number[];
}

/** Identifies the log revision an index was built from. */
export interface LogVersion {
  /** Next seq the session will hand out; grows on every append. */
  readonly seq: number;
  readonly eventCount: number;
  readonly replaceGeneration: number;
  /** Hash of the visible node list, shared with CC01's admission guard. */
  readonly surfaceHash: string;
}

export interface BlockIndex {
  readonly sessionId: string;
  readonly logVersion: LogVersion;
  readonly blocks: readonly Block[];
  readonly bySeq: ReadonlyMap<number, Block>;
  /** Events present in the log that carried no prose and no attachment. */
  readonly nonTextEvents: number;
  readonly totalEvents: number;
  /** Sum of block chars; the corpus size the read budget is spent against. */
  readonly totalChars: number;
}

/** True when the log has moved since the index was built. */
export function logVersionChanged(a: LogVersion, b: LogVersion): boolean {
  return a.seq !== b.seq || a.eventCount !== b.eventCount || a.replaceGeneration !== b.replaceGeneration;
}

export function readLogVersion(session: Session): LogVersion {
  return {
    seq: session.seq,
    eventCount: session.snapshotEvents().length,
    replaceGeneration: session.surface.replaceGeneration,
    surfaceHash: surfaceHashOf(session),
  };
}

/** A hash of the readable corpus; lets a cache prove it is serving the same text. */
export function corpusHashOf(index: BlockIndex): string {
  const hash = createHash('sha256');
  for (const block of index.blocks) {
    hash.update(block.blockId);
    hash.update('\u0000');
    hash.update(block.text);
    hash.update('\u0001');
  }
  return hash.digest('hex');
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const asNumberArray = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)) : [];

/**
 * Recover a message object from an event's `data`.
 *
 * Measured shapes differ per type: `system/message`, `assistant/message`,
 * `developer/message` and `tool/result` wrap the message under `data.message`,
 * while `user/message` stores the message itself as `data`. Handling only one
 * of those drops half the corpus, so both are tried, then `data` itself is
 * tested for a `role` before giving up.
 */
function messageOf(data: unknown): Record<string, unknown> | null {
  const record = asRecord(data);
  if (!record) return null;
  const wrapped = asRecord(record.message);
  if (wrapped) return wrapped;
  if (typeof record.role === 'string') return record;
  return null;
}

function producerOf(message: Record<string, unknown> | null): string | null {
  const source = asRecord(message && message.source);
  if (!source) return null;
  const kind = asString(source.kind);
  if (kind === 'model') {
    const provider = asString(source.provider) ?? '?';
    const model = asString(source.model) ?? '?';
    return `model:${provider}/${model}`;
  }
  if (kind === 'tool') {
    const callId = asString(source.callId);
    return callId ? `tool:${callId}` : 'tool';
  }
  return kind;
}

/**
 * Render a `tool/call` event as one line.
 *
 * The assistant message that announces the call already carries a tool-call
 * block, and that block is deliberately NOT turned into prose (see text.ts).
 * This event is the canonical readable form, so the call appears exactly once
 * in the corpus instead of twice with different formatting.
 */
function renderToolCall(data: unknown): string {
  const record = asRecord(data);
  if (!record) return '';
  const name = asString(record.name) ?? '(unnamed tool)';
  const args = record.arguments;
  if (args === undefined || args === null) return name;
  const rendered = typeof args === 'string' ? args : JSON.stringify(args);
  return `${name}(${rendered ?? ''})`;
}

/**
 * Read a summary payload.
 *
 * Measured: the durable row stores `summary` as a JSON STRING, while the
 * decoded event can hand back the array. Both are accepted — parsing the string
 * is what makes the summary's prose searchable instead of one opaque blob.
 */
function summaryContent(data: unknown): ReturnType<typeof extractContent> {
  const record = asRecord(data);
  if (!record) return { text: '', parts: [], attachments: [], blockTypes: {} };
  const summary = record.summary;
  if (typeof summary === 'string') {
    try {
      return extractContent(JSON.parse(summary));
    } catch {
      return extractContent([{ type: 'text', text: summary }]);
    }
  }
  return extractContent(summary);
}

/** Map an event type to its readable kind, or null when it carries no prose. */
function kindOf(event: SessionEvent): BlockKind | null {
  switch (event.type) {
    case 'system/message':
      return 'system';
    case 'developer/message':
      return 'developer';
    case 'user/message':
      return 'user';
    case 'assistant/message':
      return 'assistant';
    case 'tool/call':
      return 'tool-call';
    case 'tool/result':
      return 'tool-result';
    case 'compaction/summary':
      return 'summary';
    default:
      return null;
  }
}

function buildBlock(event: SessionEvent, onSurface: boolean, shadowedBy: number | null): Block | null {
  const kind = kindOf(event);
  if (kind === null) return null;
  const data = asRecord(event.data);

  let extracted: ReturnType<typeof extractContent>;
  let text: string;
  if (kind === 'tool-call') {
    // Rendered, not extracted: this payload is structure, and the announcing
    // assistant message's tool-call block is intentionally not prose.
    text = renderToolCall(event.data);
    extracted = { text, parts: [], attachments: [], blockTypes: { 'tool/call': 1 } };
  } else if (kind === 'summary') {
    extracted = summaryContent(event.data);
    text = extracted.text;
    if (!text) {
      // A summary whose body failed to parse is still an entry point; falling
      // back to the raw output beats dropping the only handle on that span.
      // DSH 0.3.0 stores rawOutput as ContentBlock[]; legacy rows stored a string.
      const raw = data && data.rawOutput;
      text = typeof raw === 'string' ? raw : Array.isArray(raw) ? extractContent(raw).text : '';
    }
  } else {
    const message = messageOf(event.data);
    extracted = extractContent(message && message.content);
    text = extracted.text;
  }

  const attachments = extracted.attachments;
  if (!text && attachments.length === 0) return null;

  const message = kind === 'tool-call' || kind === 'summary' ? null : messageOf(event.data);
  const parts = kind === 'tool-call' ? [{ kind: 'text' as const, text }] : extracted.parts.length ? extracted.parts : text ? [{ kind: 'text' as const, text }] : [];

  return {
    blockId: `b:${event.seq}`,
    seq: event.seq,
    kind,
    sourceRef: {
      seq: event.seq,
      type: event.type,
      time: asNumber(event.time),
      turn: asNumber(data && data.turn),
      step: asNumber(data && data.step),
      producer: kind === 'summary' ? 'plugin:compaction' : producerOf(message),
    },
    text,
    parts,
    attachments,
    blockTypes: extracted.blockTypes,
    chars: text.length,
    onSurface,
    shadowedBy,
    shadowedSeqs: kind === 'summary' ? asNumberArray(data && data.shadowedSeqs) : [],
  };
}

/**
 * Build the index for one session.
 *
 * `shadowedBy` is taken from the host's own `shadowedSeqs`, so a block is
 * attributed to the summary that actually replaced it. Only a CLEAN
 * `compaction/end` (no `error`) makes the shadowing real; an aborted
 * compaction leaves a `compaction/start` and, on one measured real log, a
 * `compaction/end` carrying `error` — treating those as shadowing would claim
 * originals were replaced when the surface never changed.
 */
export function buildBlockIndex(session: Session): BlockIndex {
  const events = session.snapshotEvents();
  const onSurfaceSeqs = new Set<number>(session.surface.nodes as readonly number[]);

  // Which summary actually committed. A summary is trusted only when its
  // compaction reached a clean end.
  const cleanEnded = new Set<string>();
  for (const event of events) {
    if (event.type !== 'compaction/end') continue;
    const data = asRecord(event.data);
    if (data && data.error !== undefined) continue;
    const id = asString(data && data.compactionId);
    if (id) cleanEnded.add(id);
  }

  const shadowedBy = new Map<number, number>();
  for (const event of events) {
    if (event.type !== 'compaction/summary') continue;
    const data = asRecord(event.data);
    const id = asString(data && data.compactionId);
    if (!id || !cleanEnded.has(id)) continue;
    for (const seq of asNumberArray(data && data.shadowedSeqs)) {
      // First writer wins: two summaries covering one seq would mean a corrupt
      // log, and the earlier attribution is the one the surface actually obeyed.
      if (!shadowedBy.has(seq)) shadowedBy.set(seq, event.seq);
    }
  }

  const blocks: Block[] = [];
  let nonTextEvents = 0;
  for (const event of events) {
    const block = buildBlock(event, onSurfaceSeqs.has(event.seq), shadowedBy.get(event.seq) ?? null);
    if (block) blocks.push(block);
    else nonTextEvents++;
  }

  return {
    sessionId: session.id,
    logVersion: readLogVersion(session),
    blocks,
    bySeq: new Map(blocks.map((b) => [b.seq, b])),
    nonTextEvents,
    totalEvents: events.length,
    totalChars: blocks.reduce((sum, b) => sum + b.chars, 0),
  };
}

/** Look up a block by `b:<seq>`, `sb:<seq>` (summary blocks), a bare seq, or a numeric string. */
export function blockById(index: BlockIndex, blockId: string | number): Block | null {
  if (typeof blockId === 'number') return index.bySeq.get(blockId) ?? null;
  const match = /^(s)?b:(\d+)$|^(\d+)$/.exec(blockId.trim());
  if (!match) return null;
  const block = index.bySeq.get(Number(match[2] ?? match[3])) ?? null;
  if (match[1] && block?.kind !== 'summary') return null;
  return block;
}
