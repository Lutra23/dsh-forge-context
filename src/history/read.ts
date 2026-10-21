/**
 * CC03: paging original text back out under a budget that is VERIFIED, not
 * estimated.
 *
 * Blueprint §7.2 sets the rules; each one is answered by a specific mechanism
 * here rather than by good intentions:
 *
 *   "分页同时限制消息数和宿主估算 token；默认 1200 tokens，并额外限制正文约
 *    4000 字符"                       -> three budgets, all enforced together
 *   "响应含页头低于已验证裁剪线"        -> {@link PAGE_CHAR_BUDGET} bounds the
 *                                        SERIALIZED page, header included, and
 *                                        the overshoot is measured with
 *                                        JSON.stringify rather than assumed
 *   "单条超长文本按字符偏移拆页，不能以
 *    '至少一条消息'为由突破预算"        -> a single block is split at a char
 *                                        offset; no item is ever emitted just
 *                                        because it is the last one
 *   "nextCursor 在页头，exhausted=true
 *    才表示读完"                       -> both live in `header`, and
 *                                        `exhausted` is derived from whether
 *                                        anything is actually left
 *
 * WHY THE PAGE BUDGET IS CHECKED BY SERIALIZING
 *
 * The failure this guards against is not hypothetical: this very session has a
 * tool-output ladder that samples long tool results, and a page that trips it
 * comes back to the model as a truncated head+tail sample — silently, and
 * looking complete. A char count over the body text does NOT bound the JSON,
 * because each item carries ids, a source ref and an attachment list. So the
 * budget is spent against the bytes that will actually cross the wire, and the
 * last item is trimmed (then dropped if it empties) until the page fits.
 *
 * A11 IS AN ABSENCE, AND THAT IS THE POINT
 *
 * "压缩后再读同一文件/原文 -> 明确请求的正文返回，不因以前读过只回'未变化'".
 * There is no read memo in this module — not a disabled one, not one behind a
 * flag. A read returns the text from the index, every time. A "you read this
 * already" optimisation cannot be added here without deleting this paragraph,
 * which is the intended cost of making the guarantee structural.
 */

import type { AttachmentRef } from './text.js';
import { sliceSafe, snapEnd, snapStart } from './text.js';
import { blockById, logVersionChanged, type Block, type BlockIndex, type BlockKind, type LogVersion, type SourceRef } from './blocks.js';

/** Defaults from blueprint §7.2. */
export const DEFAULT_MAX_TOKENS = 1200;
export const DEFAULT_MAX_CHARS = 4000;
export const DEFAULT_MAX_BLOCKS = 8;

/**
 * Ceiling on `JSON.stringify(page).length`.
 *
 * Slightly above {@link DEFAULT_MAX_CHARS} so the body gets essentially the
 * whole documented allowance while the envelope is still bounded. The probe
 * asserts this against real pages; it is a measured claim, not a hope.
 */
export const PAGE_CHAR_BUDGET = DEFAULT_MAX_CHARS + 1200;

/** Position in the corpus: which block, and how far into its text. */
export interface ReadCursor {
  readonly blockSeq: number;
  /** UTF-16 offset into that block's `text`. Always on a code-point boundary. */
  readonly offset: number;
}

export interface ReadRequest {
  /** Start here. Mutually exclusive with `cursor`. */
  readonly blockId?: string | number;
  /** Continue from a previous page's `header.nextCursor`. */
  readonly cursor?: ReadCursor;
  readonly maxTokens?: number;
  readonly maxChars?: number;
  readonly maxBlocks?: number;
  /** Reasoning is part of the original; excluded only when asked. */
  readonly includeReasoning?: boolean;
}

export interface ReadItem {
  readonly blockId: string;
  readonly seq: number;
  readonly kind: BlockKind;
  readonly sourceRef: SourceRef;
  /** Offset within the block's full text where this item starts. */
  readonly offset: number;
  readonly text: string;
  readonly chars: number;
  /** This block continues past this item; read on to finish it. */
  readonly truncated: boolean;
  readonly onSurface: boolean;
  readonly shadowedBy: number | null;
  /**
   * Always true, and typed as the literal so it cannot be set otherwise.
   *
   * This text is a record from the SESSION LOG. It is never the current
   * content of a path it mentions, and blueprint §7.2 forbids letting it pose
   * as one ("历史文件内容标明读取时间和 hash，不能伪装成当前磁盘内容"). The read
   * path does not touch the filesystem at all, so a stale disk read is not
   * merely discouraged -- there is no code here that could perform one. The
   * literal makes that a fact the type system holds, not a habit.
   */
  readonly historical: true;
  /** When the host recorded this event; the "read time" for a file's snapshot. */
  readonly recordedAt: number | null;
  /** Official refs. There is no caption here and there never will be. */
  readonly attachments: readonly AttachmentRef[];
}

export type StopReason = 'exhausted' | 'char-budget' | 'token-budget' | 'block-budget' | 'page-size';

export interface ReadPage {
  readonly header: {
    readonly sessionId: string;
    readonly logVersion: LogVersion;
    /** Where this page began; null for a fresh read of `blockId`. */
    readonly from: ReadCursor | null;
    /** Resume here. Null exactly when `exhausted`. */
    readonly nextCursor: ReadCursor | null;
    readonly exhausted: boolean;
    readonly stoppedBy: StopReason;
    readonly blocks: number;
    /** Body characters returned. */
    readonly chars: number;
    /** Estimated tokens, with the source of the estimate stated. */
    readonly estTokens: number;
    readonly tokenSource: 'host' | 'approx';
    readonly budgets: { readonly maxTokens: number; readonly maxChars: number; readonly maxBlocks: number };
    /**
     * Serialized size of the page AS IT WAS BUDGETED, so the envelope claim is
     * auditable. Measured with `pageChars` itself at 0; the returned object's
     * own JSON is larger by exactly the digits of this field.
     */
    readonly pageChars: number;
  };
  readonly items: readonly ReadItem[];
  /** Set when the requested starting point no longer exists. */
  readonly invalid?: { readonly reason: string; readonly nextAction: string; readonly detail?: string };
}

/**
 * Host-supplied token estimate for a piece of text.
 *
 * The runtime wires this to the host's own meter. When it is absent the caller
 * gets {@link approxTokens} and the page header says `tokenSource: 'approx'` —
 * because "the host estimated this" and "a plugin guessed this" are different
 * facts, and a budget decision made on a guess should be visible as one.
 */
export type TokenEstimator = (text: string) => number;

/**
 * Fallback estimate: CJK counts roughly one token per character, everything
 * else roughly a quarter.
 *
 * Deliberately conservative (it over-counts Latin text), because the cost of
 * over-estimating is a shorter page while the cost of under-estimating is a
 * truncated one.
 */
export function approxTokens(text: string): number {
  let cjk = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xff00 && cp <= 0xffef) ||
      (cp >= 0x20000 && cp <= 0x3ffff)
    ) {
      cjk++;
    }
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}

/** Text of a block as the caller asked to see it. */
function visibleText(block: Block, includeReasoning: boolean): string {
  if (includeReasoning || block.parts.length === 0) return block.text;
  return block.parts
    .filter((p) => p.kind !== 'reasoning')
    .map((p) => p.text)
    .join('\n\n');
}

/** First block at or after `seq`. Blocks are seq-ordered by construction. */
function blockAtOrAfter(index: BlockIndex, seq: number): Block | null {
  for (const block of index.blocks) {
    if (block.seq >= seq) return block;
  }
  return null;
}

/**
 * Read one page of original text.
 *
 * `index` must have been built from the same session; a caller holding a cursor
 * across a session change gets an explicit `invalid` rather than text from the
 * wrong revision.
 */
export function readPage(
  index: BlockIndex,
  request: ReadRequest = {},
  options: { estimateTokens?: TokenEstimator; expectedLogVersion?: LogVersion } = {},
): ReadPage {
  const bound = (value: number | undefined, fallback: number, maximum: number): number =>
    value === undefined ? fallback : Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(maximum, Math.floor(value))) : fallback;
  const maxTokens = bound(request.maxTokens, DEFAULT_MAX_TOKENS, 8192);
  const maxChars = bound(request.maxChars, DEFAULT_MAX_CHARS, DEFAULT_MAX_CHARS);
  const maxBlocks = bound(request.maxBlocks, DEFAULT_MAX_BLOCKS, DEFAULT_MAX_BLOCKS);
  const includeReasoning = request.includeReasoning ?? true;
  const estimate = options.estimateTokens;
  const budgets = { maxTokens, maxChars, maxBlocks };

  const base = {
    sessionId: index.sessionId,
    logVersion: index.logVersion,
    budgets,
  };

  // A cursor from a different log revision would silently return the wrong
  // text; report it instead. Blueprint §7.2: stale corpora must be invalidated,
  // and the caller must be told WHY rather than handed a plausible fragment.
  if (options.expectedLogVersion && logVersionChanged(options.expectedLogVersion, index.logVersion)) {
    return {
      header: {
        ...base,
        from: request.cursor ?? null,
        nextCursor: null,
        exhausted: false,
        stoppedBy: 'exhausted',
        blocks: 0,
        chars: 0,
        estTokens: 0,
        tokenSource: estimate ? 'host' : 'approx',
        pageChars: 0,
      },
      items: [],
      invalid: {
        reason: 'the session log changed since this cursor was issued',
        nextAction: 'rebuild the index and restart the read from a blockId',
      },
    };
  }

  // Resolve the starting point. A cursor wins over blockId when both are given,
  // because the cursor is the more specific claim.
  let cursor: ReadCursor | null = null;
  let startBlock: Block | null = null;
  if (request.cursor) {
    if (!Number.isInteger(request.cursor.blockSeq) || !Number.isInteger(request.cursor.offset) || request.cursor.offset < 0) throw new Error('invalid read cursor');
    const block = index.bySeq.get(request.cursor.blockSeq);
    if (!block) {
      return {
        header: {
          ...base,
          from: request.cursor,
          nextCursor: null,
          exhausted: false,
          stoppedBy: 'exhausted',
          blocks: 0,
          chars: 0,
          estTokens: 0,
          tokenSource: estimate ? 'host' : 'approx',
          pageChars: 0,
        },
        items: [],
        invalid: {
          reason: `block ${request.cursor.blockSeq} is not in this session's log`,
          nextAction: 'search for the text again to get a current blockId',
        },
      };
    }
    cursor = { blockSeq: block.seq, offset: Math.max(0, Math.min(request.cursor.offset, visibleText(block, includeReasoning).length)) };
    startBlock = block;
  } else if (request.blockId !== undefined) {
    startBlock = blockById(index, request.blockId);
    if (!startBlock) {
      return {
        header: {
          ...base,
          from: null,
          nextCursor: null,
          exhausted: false,
          stoppedBy: 'exhausted',
          blocks: 0,
          chars: 0,
          estTokens: 0,
          tokenSource: estimate ? 'host' : 'approx',
          pageChars: 0,
        },
        items: [],
        invalid: {
          reason: `no block matches ${JSON.stringify(request.blockId)}`,
          nextAction: 'search the session, then read the blockId a hit reports',
          detail: '两个集合不等价：候选列的是表面节点，read 查的是正文块。只含 tool-call 等结构块的节点（assistant/message 等）在表面上有 seq 但没有可读正文，candidates 会在 structureOnlySeqs 里列出它们。若该 seq 来自候选，先核对 structureOnlySeqs 再决定是否补读；这不表示原文丢失。',
        },
      };
    }
    cursor = { blockSeq: startBlock.seq, offset: 0 };
  } else {
    // No anchor: start at the beginning of the readable corpus.
    startBlock = index.blocks[0] ?? null;
    cursor = startBlock ? { blockSeq: startBlock.seq, offset: 0 } : null;
  }

  const from = cursor ? { ...cursor } : null;
  const items: ReadItem[] = [];
  let chars = 0;
  let tokens = 0;
  let stoppedBy: StopReason = 'exhausted';

  const tokenSource: 'host' | 'approx' = estimate ? 'host' : 'approx';
  const countTokens = (text: string): number => (estimate ? estimate(text) : approxTokens(text));

  /** Serialize the page as it would be returned, to spend the real budget. */
  const pageOf = (nextCursor: ReadCursor | null, isExhausted: boolean, stop: StopReason): ReadPage => ({
    header: {
      ...base,
      from,
      nextCursor,
      exhausted: isExhausted,
      stoppedBy: stop,
      blocks: items.length,
      chars,
      estTokens: tokens,
      tokenSource,
      pageChars: 0,
    },
    items,
  });
  /**
   * Serialize the page as it would be returned, to spend the real budget.
   *
   * Measured with the LONGEST stop reason substituted in, because the reason is
   * part of the JSON: budgeting against whichever word happens to be current
   * would let the same page measure differently depending on why it stopped,
   * and a claimed upper bound that moves by three bytes is not one.
   */
  const sizeOf = (page: ReadPage): number =>
    JSON.stringify({ ...page, header: { ...page.header, stoppedBy: 'token-budget' } }).length;

  let block: Block | null = startBlock;
  while (block) {
    const full = visibleText(block, includeReasoning);
    const offset = cursor && cursor.blockSeq === block.seq ? cursor.offset : 0;

    // Remaining text in this block, snapped forward off any surrogate pair so
    // the item never starts mid-character.
    const safeStart = snapStart(full, Math.min(offset, full.length));
    const remaining = full.length - safeStart;

    if (remaining === 0 && block.attachments.length === 0) {
      // Nothing left here; move on. A zero-length empty item would be noise.
      cursor = null;
      block = blockAtOrAfter(index, block.seq + 1);
      continue;
    }

    if (items.length >= maxBlocks) {
      stoppedBy = 'block-budget';
      break;
    }

    // How much of this block fits. Both remaining budgets apply; the char
    // budget is the body allowance, the page check below is the envelope.
    const bodyLeft = Math.max(0, maxChars - chars);
    const tokenLeft = Math.max(0, maxTokens - tokens);
    let take = remaining;
    if (take > bodyLeft) take = bodyLeft;
    if (take <= 0 && remaining > 0) {
      stoppedBy = tokenLeft <= 0 ? 'token-budget' : 'char-budget';
      break;
    }
    // Snap the END back off a surrogate pair as well, so the item never ends
    // mid-character. Between this and `safeStart`, every code unit of the block
    // lands in exactly one page.
    let end = snapEnd(full, safeStart + take);
    if (end <= safeStart && remaining > 0) {
      // The snap ate the whole allowance (a single astral character at the
      // boundary). Take the pair whole rather than emitting nothing forever.
      end = Math.min(full.length, safeStart + 2);
    }
    let text = full.slice(safeStart, end);
    if (countTokens(text) > tokenLeft) {
      let low = 0, high = text.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (countTokens(text.slice(0, mid)) <= tokenLeft) low = mid; else high = mid - 1;
      }
      end = snapEnd(full, safeStart + low);
      text = full.slice(safeStart, end);
      if (end <= safeStart) { cursor = { blockSeq: block.seq, offset: safeStart }; stoppedBy = 'token-budget'; break; }
    }

    const truncated = end < full.length;
    const item: ReadItem = {
      blockId: block.blockId,
      seq: block.seq,
      kind: block.kind,
      sourceRef: block.sourceRef,
      offset: safeStart,
      text,
      chars: text.length,
      truncated,
      onSurface: block.onSurface,
      shadowedBy: block.shadowedBy,
      historical: true,
      recordedAt: block.sourceRef.time,
      attachments: block.attachments,
    };

    const nextCursorAfterItem: ReadCursor | null = truncated
      ? { blockSeq: block.seq, offset: end }
      : (() => {
          const next = blockAtOrAfter(index, block.seq + 1);
          return next ? { blockSeq: next.seq, offset: 0 } : null;
        })();

    items.push(item);
    chars += text.length;
    tokens += countTokens(text);

    // Spend the ENVELOPE budget against the real serialization. Item JSON
    // overhead (ids, source ref, attachment list) is invisible to a char count,
    // so trimming has to happen against the bytes that will be returned.
    let envelopeTrimmed = false;
    let size = sizeOf(pageOf(nextCursorAfterItem, nextCursorAfterItem === null, 'char-budget'));
    while (size > PAGE_CHAR_BUDGET && text.length > 0) {
      const cut = Math.max(1, size - PAGE_CHAR_BUDGET);
      const newEnd = snapEnd(full, Math.max(safeStart, end - cut));
      if (newEnd <= safeStart) break;
      end = newEnd;
      text = full.slice(safeStart, end);
      const previousItem = items[items.length - 1] as ReadItem;
      chars -= previousItem.chars - text.length;
      tokens -= countTokens(previousItem.text) - countTokens(text);
      const trimmed: ReadItem = { ...item, text, chars: text.length, truncated: true };
      items[items.length - 1] = trimmed;
      envelopeTrimmed = true;
      size = sizeOf(pageOf({ blockSeq: block.seq, offset: end }, false, 'page-size'));
    }
    if (size > PAGE_CHAR_BUDGET) {
      // Even an empty item does not fit -- the envelope is saturated by what is
      // already here. Drop it and stop; the cursor points back at this block so
      // the next page starts exactly where this one ran out.
      const dropped = items.pop();
      if (dropped) {
        chars -= dropped.chars;
        tokens -= countTokens(dropped.text);
        cursor = { blockSeq: dropped.seq, offset: dropped.offset };
      }
      stoppedBy = 'page-size';
      break;
    }

    if (truncated || envelopeTrimmed) {
      cursor = { blockSeq: block.seq, offset: end };
      // The block continues, so this page is not the end. Naming the binding
      // budget matters because the caller's next move differs: an envelope stop
      // means "the IDs and refs cost more than the text did", which is not
      // something a bigger maxChars alone explains.
      stoppedBy = envelopeTrimmed ? 'page-size' : tokens >= maxTokens ? 'token-budget' : 'char-budget';
      break;
    }
    cursor = nextCursorAfterItem;
    block = nextCursorAfterItem ? (index.bySeq.get(nextCursorAfterItem.blockSeq) ?? null) : null;
    if (!block) {
      // Nothing after this block: the read ran off the end of the corpus, and
      // the null cursor below is what reports it.
      stoppedBy = 'exhausted';
      break;
    }
  }

  // `exhausted` means "nothing follows", and a null cursor is the only proof of
  // that: every budget stop leaves a cursor pointing at the unread remainder,
  // and every exhausted exit ran off the end of the corpus. Deriving it from
  // the cursor rather than from which branch left the loop keeps the two from
  // ever disagreeing.
  const done = cursor === null;
  const page = pageOf(cursor, done, done ? 'exhausted' : stoppedBy);
  if (!done && items.length === 0) return {...page, invalid:{reason:'The text or attachment metadata cannot fit this page budget.',nextAction:'Increase the token budget; for oversized attachment metadata inspect the original message in the desktop history.'}};
  const withSize: ReadPage = { ...page, header: { ...page.header, pageChars: sizeOf(page) } };
  return withSize;
}

/** Walk every page of ONE block. Used by tests and by an explicit full read. */
export function readAll(
  index: BlockIndex,
  blockId: string | number,
  options: { estimateTokens?: TokenEstimator; maxChars?: number; maxTokens?: number; includeReasoning?: boolean } = {},
): { text: string; pages: number; exhausted: boolean; invalid?: { reason: string; nextAction: string; detail?: string } } {
  const target = blockById(index, blockId);
  if (!target) {
    // An empty string would be indistinguishable from "this block really is
    // empty", which is exactly the confusion a caller must not have to untangle.
    return {
      text: '',
      pages: 0,
      exhausted: false,
      invalid: { reason: `no block matches ${JSON.stringify(blockId)}`, nextAction: 'search the session, then read the blockId a hit reports',
        detail: '同 readPage：候选列的是表面节点，read 查的是正文块，两个集合不等价。只含 tool-call 等结构块的节点有 seq 但没有可读正文，candidates 会在 structureOnlySeqs 里列出它们；这不表示原文丢失。' },
    };
  }

  const parts: string[] = [];
  let cursor: ReadCursor | undefined;
  let pages = 0;
  for (;;) {
    const request: ReadRequest = {
      ...(cursor ? { cursor } : { blockId }),
      maxBlocks: 1,
      ...(options.maxChars === undefined ? {} : { maxChars: options.maxChars }),
      ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
      ...(options.includeReasoning === undefined ? {} : { includeReasoning: options.includeReasoning }),
    };
    const page = readPage(index, request, options.estimateTokens ? { estimateTokens: options.estimateTokens } : {});
    pages++;
    if (page.invalid) return { text: parts.join(''), pages, exhausted: false, invalid: page.invalid };

    // Stop AT THE END OF THE TARGET BLOCK. A page past the last chunk carries a
    // cursor pointing at the next block, and following it would silently append
    // unrelated text -- measured: it broke the round-trip for the Chinese
    // fixture and for a real shadowed tool result, while passing for a block
    // that happened to be last in the corpus.
    const foreign = page.items.find((item) => item.seq !== target.seq);
    for (const item of page.items) {
      if (item.seq !== target.seq) break;
      parts.push(item.text);
    }
    if (foreign) return { text: parts.join(''), pages, exhausted: false };

    const next = page.header.nextCursor;
    if (page.header.exhausted || next === null) return { text: parts.join(''), pages, exhausted: true };
    if (next.blockSeq !== target.seq) return { text: parts.join(''), pages, exhausted: true };
    cursor = next;
    if (pages > 10_000) return { text: parts.join(''), pages, exhausted: false };
  }
}
