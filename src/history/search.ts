/**
 * CC03: searching the session's own originals, under a cache that cannot serve
 * the wrong revision.
 *
 * THE SCOPE IS ONE SESSION, AND THAT IS A DECISION
 *
 * Blueprint §7.2: "跨会话搜索首版不开放." That is implemented here as an
 * absence of API surface, not as a runtime check: {@link searchSession} takes a
 * {@link BlockIndex}, and an index is built from exactly one session and
 * carries that session's id. There is no function in this file that accepts two
 * sessions or a session list, so a caller cannot accidentally widen the scope.
 * A12 states the consequence directly — "不共享可见性" — and two sessions that
 * touched the same path must never see each other's text.
 *
 * THE CACHE IS KEYED BY LOG REVISION, NOT BY TIME
 *
 * §7.2: "搜索语料按会话与日志版本缓存；新事件或替换后失效." A TTL would be
 * the obvious implementation and the wrong one: it would serve a stale corpus
 * for up to the TTL after a compaction, which is exactly when the corpus
 * changed meaning. The key is the session id plus the {@link LogVersion}
 * (next seq, event count, replace generation), so the cache is invalid by
 * construction the moment the log moves, with no clock involved.
 *
 * MATCHING IS DELIBERATELY DUMB
 *
 * Case-insensitive substring, AND across whitespace-separated terms. No fuzzy
 * matching, no stemming, no ranking by "relevance": a search whose hits cannot
 * be verified by looking at the text is worse than no search, because the whole
 * point is to find the ORIGINAL that a summary replaced. Every hit therefore
 * reports the exact `[start, end)` offsets it matched, so a caller can re-derive
 * the hit without trusting the ranker.
 */

import type { ReadCursor } from './read.js';
import { logVersionChanged, type BlockIndex, type BlockKind, type LogVersion } from './blocks.js';
import type { AttachmentRef } from './text.js';
import { snapEnd, snapStart } from './text.js';

/** One matched span inside one block. */
export interface SearchHit {
  readonly blockId: string;
  readonly seq: number;
  readonly kind: BlockKind;
  /** Offsets of the MATCH in the block's full text, snapped to code points. */
  readonly start: number;
  readonly end: number;
  /** A bounded window around the match, for display and for ranking by eye. */
  readonly preview: string;
  /** Offset of `preview[0]` in the block text, so the two line up. */
  readonly previewStart: number;
  readonly onSurface: boolean;
  readonly shadowedBy: number | null;
  readonly attachments: readonly AttachmentRef[];
  /** Resume a read exactly at this hit. */
  readonly cursor: ReadCursor;
}

export interface SearchPage {
  readonly header: {
    readonly sessionId: string;
    readonly query: string;
    readonly terms: readonly string[];
    readonly logVersion: LogVersion;
    readonly limit: number;
    readonly offset: number;
    readonly returned: number;
    readonly totalHits: number;
    readonly truncated: boolean;
    readonly nextOffset: number | null;
    /** Whether the served corpus was rebuilt for this call. */
    readonly corpus: 'rebuilt' | 'cached';
    readonly scannedBlocks: number;
    readonly corpusChars: number;
  };
  readonly hits: readonly SearchHit[];
}

export const DEFAULT_SEARCH_LIMIT = 5;
export const MAX_SEARCH_LIMIT = 20;

/** Split a query into terms; empty terms are dropped so `"  "` is not a match-all. */
export function parseQuery(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

const PREVIEW_RADIUS = 120;

/**
 * Every occurrence of EVERY term, merged and sorted by position.
 *
 * Reporting only the first term's spans would be a quiet lie: a hit claims "this
 * block contains all the terms", so the offsets have to show where each one is.
 * Sorting by (start, end) also makes paging stable — a caller resuming at
 * `nextOffset` sees the same order a first call would have seen, which a
 * relevance sort could not promise.
 */
function findMatches(text: string, terms: readonly string[]): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const term of terms) {
    // Lowercasing can expand Unicode (e.g. İ), shifting every later offset.
    const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const matches = [...text.matchAll(pattern)];
    if (!matches.length) return [];
    for (const match of matches) spans.push({ start: match.index!, end: match.index! + match[0].length });
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  return spans;
}

/**
 * A session-scoped corpus cache.
 *
 * One instance serves a bounded number of sessions; each entry is discarded the
 * moment its log version changes, so the memory cost is bounded by live
 * sessions rather than by history.
 */
export class CorpusCache {
  private readonly entries = new Map<string, { index: BlockIndex; lower: Map<number, string> }>();

  /**
   * The index for this session, rebuilt only when the log revision moved.
   *
   * `rebuilt` is reported rather than inferred so a caller can tell a cache hit
   * from a silent rebuild — the two look identical from the outside otherwise,
   * and a cache that never hits is a performance bug worth seeing.
   */
  get(index: BlockIndex): { index: BlockIndex; lower: Map<number, string>; state: 'rebuilt' | 'cached' } {
    const existing = this.entries.get(index.sessionId);
    if (existing && !logVersionChanged(existing.index.logVersion, index.logVersion)) {
      return { index: existing.index, lower: existing.lower, state: 'cached' };
    }
    const lower = new Map<number, string>();
    for (const block of index.blocks) lower.set(block.seq, block.text.toLowerCase());
    this.entries.set(index.sessionId, { index, lower });
    return { index, lower, state: 'rebuilt' };
  }

  /** Drop one session, or everything. Used when a session ends or is retired. */
  invalidate(sessionId?: string): void {
    if (sessionId === undefined) this.entries.clear();
    else this.entries.delete(sessionId);
  }

  get size(): number {
    return this.entries.size;
  }
}

/**
 * Search one session's originals and summaries.
 *
 * Summaries are searched too, and that matters: after a compaction the only
 * thing still on the surface is the summary, and a user asking "where did we
 * discuss X" needs to find the summary even when the original is one hop
 * further down. Each hit says which it is via `kind` and `shadowedBy`.
 */
export function searchSession(
  index: BlockIndex,
  query: string,
  options: { limit?: number; offset?: number; cache?: CorpusCache; seqs?: readonly number[]; onSurface?: boolean } = {},
): SearchPage {
  const terms = parseQuery(query);
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(Math.floor(options.limit!), MAX_SEARCH_LIMIT)) : DEFAULT_SEARCH_LIMIT;
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset!)) : 0;

  const corpus = options.cache ? options.cache.get(index) : null;

  const all: SearchHit[] = [];
  let scanned = 0;
  if (terms.length > 0) {
    const allowed = options.seqs ? new Set(options.seqs) : null;
    for (const block of [...index.blocks].reverse()) {
      if ((allowed && !allowed.has(block.seq)) || (options.onSurface !== undefined && block.onSurface !== options.onSurface)) continue;
      scanned++;
      const text = block.text;
      // Match original UTF-16 offsets; do not derive cursors from transformed text.
      for (const span of findMatches(text, terms)) {
        const previewStart = snapStart(text, Math.max(0, span.start - PREVIEW_RADIUS));
        const previewEnd = snapEnd(text, Math.min(text.length, span.end + PREVIEW_RADIUS));
        all.push({
          blockId: block.blockId,
          seq: block.seq,
          kind: block.kind,
          start: span.start,
          end: span.end,
          preview: text.slice(previewStart, previewEnd),
          previewStart,
          onSurface: block.onSurface,
          shadowedBy: block.shadowedBy,
          // Attachments ride along so a hit inside a block that also carried an
          // image still hands back the official ref; the text match and the
          // attachment are facts about the same original.
          attachments: block.attachments,
          cursor: { blockSeq: block.seq, offset: span.start },
        });
      }
    }
  }

  const hits = all.slice(offset, offset + limit);
  const nextOffset = offset + hits.length < all.length ? offset + hits.length : null;
  return {
    header: {
      sessionId: index.sessionId,
      query,
      terms,
      logVersion: index.logVersion,
      limit,
      offset,
      returned: hits.length,
      totalHits: all.length,
      truncated: nextOffset !== null,
      nextOffset,
      corpus: corpus ? corpus.state : 'rebuilt',
      scannedBlocks: scanned,
      corpusChars: index.totalChars,
    },
    hits,
  };
}

/*
 * A hit is a POINTER, not a copy: callers re-read through the read path so a
 * hit never becomes a second, divergent source of the same text. That is why
 * there is no "give me the block for this hit" helper here -- the only way back
 * to the text is `readPage`, which is the module that owns the budget rules.
 */
