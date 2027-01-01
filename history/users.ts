/**
 * The session's REAL user messages, addressable directly.
 *
 * WHY THIS MODULE EXISTS: STEP COUNT, NOT SEARCH POWER
 *
 * Measured on 2026-10-11: writing one summary took an archaeology round trip
 * first. `candidates` listed `sourceSeqs` and nothing readable, so the agent had
 * to page `blocks` (which reports `kind` but no text and no producer — the
 * plugin's own snapshots are `user`-role too, so `kind: 'user'` cannot tell a
 * person from a `memo-recall` injection), then `read` the survivors, then guess
 * which of them the summary gate would demand as `origin: 'user'`. Every one of
 * those calls was spent re-deriving a fact the log already had.
 *
 * A better SEARCH would not have fixed that: `searchSession` is a deliberate
 * substring matcher, and it can only find a message whose words the caller
 * already remembers. The missing capability was enumeration.
 *
 * ONE CRITERION, SHARED WITH THE GATE
 *
 * "Real user" is `source.kind === 'user'` and nothing else — the same single
 * criterion `readUserAdmissionSeq` (protection boundary), `readSpanUserInput`
 * (write-time review) and the origin=user anti-forgery check use. This module
 * does not introduce a fourth opinion about who the user is; a node this file
 * lists as substantive is exactly a node the summary gate will demand, so
 * `candidates` and the refusal it prevents can never disagree.
 *
 * A MESSAGE IS A POINTER WITH A PREVIEW, NEVER A SECOND COPY
 *
 * The full text is reachable by `read {seq}` and the log stays the only source
 * of it. This module hands back a bounded opening of each message plus its true
 * `chars`, the way a hit is a pointer back to the original. Nothing here is
 * cached: the block index is passed in or built per call, keyed to the log
 * revision by construction, the same rule CC03 set for the search corpus.
 *
 * AND NO MESSAGE EVER DISAPPEARS FROM THE LIST
 *
 * A budget that drops messages is worse than no list: the caller cannot miss
 * what it never saw. So the page budget is spent by TRUNCATING each message
 * (`truncated: true`, `chars` still true), never by eliding entries. Even the
 * degenerate "budget too small for a floor" case returns every message with an
 * empty `text` and an honest `truncated` — the count and the seqs stay right.
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { buildBlockIndex, type BlockIndex } from './blocks.js';

/**
 * Messages at or above this many characters are substantive outright.
 *
 * v2 (2026-10-20, corpus audit of 2,169 real user messages): the old rule
 * "shorter than 8 ⇒ nudge" was calibrated for English ("continue" is 8 chars)
 * and silently deleted real Chinese directives — 「开启心流模式」「写日记记录所学」
 * 「跑一下注册机」「把这个启动起来」 are all 6–7 chars; 642 of 2,169 real
 * messages were classified nudge and over half of the unique ones were real
 * instructions, standing preferences, or state reports. The direction is now
 * INVERTED (see isSubstantiveText): a short message is a nudge only when it
 * proves itself pure consent/acknowledgement. A false positive costs one
 * summary line; a false negative deletes the user's words forever.
 *
 * Calibration, not law — same status as MIN_GAIN_RATIO. Lives here rather than
 * in the tool layer because both the listing (this file) and the write-time gate
 * (`readSpanUserInput`) must agree on which seqs demand `origin: 'user'`.
 */
export const MIN_SUBSTANTIVE_USER_CHARS = 8;

/** Pure punctuation/symbols/whitespace — carries no word content at all. */
const NO_WORD_RE = /^[\s\p{P}\p{S}]*$/u;

/**
 * "Pure consent" — grants permission or continues but adds NO new task
 * content: 继续 / 好的 / ok / 可以，你做吧 / 按你说的做吧 / 那你继续来做吧 /
 * 你自己决定吧 / 好了，先这样。A task OBJECT (压缩/cc01/注册机/第一步/重启…)
 * breaks the match, so 「你继续压缩吧」「先做第一步吧」「好，重启」「写日记记录所学」
 * all stay substantive. The bar for matching is deliberately narrow: an
 * unrecognized short message is substantive, never a nudge.
 */
const CONSENT_ONLY_RE = new RegExp(
  '^(?:'
  + '(?:那|就)?\\s*(?:你)?\\s*(?:继续|接着)\\s*(?:你)?\\s*(?:来|去|做|干|忙|试)*\\s*[吧了呀啊]*'
  + '|(?:那|就|先)?\\s*(?:你)?\\s*(?:去)?\\s*[做写改删调跑压弄看][吧了呀啊]+'
  + '|(?:go\\s*on|ok+|okay|yes+|yeah|sure|好的?|可以|行|嗯+|[做来干过试][吧了呀啊]*)'
  + '|(?:那|就|先|都)?\\s*(?:你)?\\s*(?:可以|好的?|行|嗯+|ok+|okay)\\s*(?:[，,。!]\\s*)?(?:你)?\\s*(?:自己)?\\s*(?:继续|接着|做|来|干|过|试|看着办|决定|随便|随意)?\\s*(?:吧|了|啊|呀|哈)*'
  + '|(?:按|照|听|随)你(?:说的?|的|安排|定)?(?:做|办|来|继续|处理)?[吧呀啊]*'
  + '|你\\s*(?:自己)?\\s*(?:决定|看着办|随意|随便|安排)[吧呀啊]*'
  + ')[。!！.？?\\s]*$',
  'i',
);

/** v2 substantive test — see MIN_SUBSTANTIVE_USER_CHARS for the calibration note. */
export function isSubstantiveText(text: string): boolean {
  const t = text.trim();
  if (t.length === 0 || NO_WORD_RE.test(t)) return false;
  if (t.length >= MIN_SUBSTANTIVE_USER_CHARS) return true;
  return !CONSENT_ONLY_RE.test(t);
}

export const DEFAULT_USER_MESSAGE_LIMIT = 20;
export const MAX_USER_MESSAGE_LIMIT = 100;

/** Per-message cap when the page fits its whole budget. */
export const USER_MESSAGE_EXCERPT_CHARS = 1600;

/** Page budget for the standalone listing; candidates use a smaller one. */
export const USER_MESSAGE_PAGE_CHARS = 12000;

/** Candidates embed their span's messages under this budget. */
export const USER_MESSAGE_SPAN_CHARS = 6000;

/** The whole `candidates` answer shares this much embedded user text. */
export const USER_MESSAGE_LIST_CHARS = 24000;

/** A candidate never embeds less than this, however many candidates there are. */
export const USER_MESSAGE_SPAN_FLOOR_CHARS = 1200;

/** Every listed message keeps at least this much text when the budget is tight. */
export const USER_MESSAGE_FLOOR_CHARS = 160;

export type UserMessageOrder = 'newest' | 'oldest';

/** One real user message, as the caller meets it. */
export interface UserMessage {
  readonly seq: number;
  readonly blockId: string;
  readonly time: number | null;
  readonly turn: number | null;
  readonly step: number | null;
  /** Length of the message's readable text; 0 when the log carries no prose. */
  readonly chars: number;
  /** False when the event has no readable block at all (structure-only node). */
  readonly readable: boolean;
  /** Retainable content: long enough to mean something, or carrying attachments. */
  readonly substantive: boolean;
  readonly attachments: number;
  /** Currently visible to the model. Reported, never used to filter. */
  readonly onSurface: boolean;
  /** Seq of the `compaction/summary` that shadowed this message, if any. */
  readonly shadowedBy: number | null;
  readonly text: string;
  /** True when `text` is an opening of the message rather than all of it. */
  readonly truncated: boolean;
}

export interface UserMessageBudget {
  readonly pageChars: number;
  readonly perMessageChars: number;
  readonly usedChars: number;
  readonly truncatedMessages: number;
}

export interface UserMessageList {
  readonly sessionId: string;
  readonly order: UserMessageOrder;
  readonly offset: number;
  readonly limit: number;
  readonly returned: number;
  readonly totalMessages: number;
  readonly totalSubstantive: number;
  readonly nextOffset: number | null;
  readonly withText: boolean;
  readonly budget: UserMessageBudget;
  /** How to get the rest of anything this list shortened. */
  readonly readHint: string;
  readonly messages: readonly UserMessage[];
}

export interface UserMessageOptions {
  readonly limit?: number;
  readonly offset?: number;
  readonly order?: UserMessageOrder;
  /** `false` returns the index alone: seqs, sizes, flags, no text at all. */
  readonly withText?: boolean;
  readonly maxChars?: number;
  readonly perMessageChars?: number;
  /** A block index already built by the caller; never cached here. */
  readonly index?: BlockIndex;
}

/** A span's real user messages: the list plus the gate's own two seq sets. */
export interface UserMessageSpanView {
  readonly seqs: readonly number[];
  readonly substantiveSeqs: readonly number[];
  readonly truncatedSeqs: readonly number[];
  readonly budget: UserMessageBudget;
  readonly note: string;
  readonly messages: readonly UserMessage[];
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Is this event a message the person actually sent?
 *
 * `source.kind === 'user'` and nothing else. Plugin-owned snapshots
 * (`memo-recall`, `runtime-context`, `skill-catalog`, `compact-checkpoint`,
 * `forge-context-retired`) are user-ROLE messages and would be listed by a
 * role check; they are not the user.
 */
export function isRealUserEvent(event: SessionEvent): boolean {
  if (event.type !== 'user/message') return false;
  const data = asRecord(event.data);
  const source = data === null ? null : asRecord(data['source']);
  return source !== null && source['kind'] === 'user';
}

interface Found {
  readonly event: SessionEvent;
  readonly data: Record<string, unknown> | null;
}

/** Every real user event in the log, in log order. */
function collectRealUserEvents(session: Session, allowed?: ReadonlySet<number>): Found[] {
  const found: Found[] = [];
  for (const event of session.snapshotEvents()) {
    if (allowed !== undefined && !allowed.has(event.seq)) continue;
    if (!isRealUserEvent(event)) continue;
    found.push({event, data: asRecord(event.data)});
  }
  return found;
}

/**
 * Split a char budget across messages so that NONE of them disappears.
 *
 * Two tiers. First every message is guaranteed an opening (its own length when
 * it is short, otherwise an equal share of the floor budget); only then is what
 * is left handed out in proportion to what each message still wants, largest
 * fractional remainder first, so the same input always splits the same way. The
 * sum never exceeds the budget, which is what makes the page size predictable
 * for a caller paying for it in tokens.
 */
function allocateText(lengths: readonly number[], budget: number, perMessage: number): number[] {
  const want = lengths.map((n) => Math.min(n, perMessage));
  const total = want.reduce((a, b) => a + b, 0);
  if (total <= budget) return want;
  const count = lengths.length;
  if (count === 0 || budget <= 0) return lengths.map(() => 0);
  const floors = want.map((n) => Math.min(n, Math.floor(budget / count)));
  const used = floors.reduce((a, b) => a + b, 0);
  const left = budget - used;
  const rest = want.map((n, i) => Math.max(0, n - (floors[i] as number)));
  const restTotal = rest.reduce((a, b) => a + b, 0);
  if (left <= 0 || restTotal <= 0) return floors;
  const exact = rest.map((n) => (n * left) / restTotal);
  const take = exact.map((value) => Math.floor(value));
  let assigned = take.reduce((a, b) => a + b, 0);
  const byRemainder = exact
    .map((value, i) => ({i, frac: value - Math.floor(value)}))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (const {i} of byRemainder) {
    if (assigned >= left) break;
    if ((take[i] as number) < (rest[i] as number)) {
      take[i] = (take[i] as number) + 1;
      assigned += 1;
    }
  }
  return floors.map((floor, i) => Math.min(want[i] as number, floor + (take[i] as number)));
}

interface Skeleton {
  readonly seq: number;
  readonly blockId: string;
  readonly time: number | null;
  readonly turn: number | null;
  readonly step: number | null;
  readonly chars: number;
  readonly readable: boolean;
  readonly substantive: boolean;
  readonly attachments: number;
  readonly onSurface: boolean;
  readonly shadowedBy: number | null;
  readonly full: string;
}

function skeletonOf(found: Found, index: BlockIndex): Skeleton {
  const {event, data} = found;
  const block = index.bySeq.get(event.seq);
  const text = block?.text ?? '';
  const attachments = block?.attachments.length ?? 0;
  return {
    seq: event.seq,
    blockId: `b:${event.seq}`,
    time: asNumber(event.time),
    turn: asNumber(data === null ? null : data['turn']),
    step: asNumber(data === null ? null : data['step']),
    chars: text.length,
    readable: block !== undefined,
    substantive: attachments > 0 || isSubstantiveText(text),
    attachments,
    onSurface: block?.onSurface ?? false,
    shadowedBy: block?.shadowedBy ?? null,
    full: text,
  };
}

/** Page-level text: every entry keeps its opening (and tail when budget >= floor), long ones are shortened. */
function sliceUserExcerpt(full: string, allowance: number): string {
  if (allowance <= 0) return '';
  if (full.length <= allowance) return full;
  const marker = '\n…[中间省略]…\n';
  if (allowance < USER_MESSAGE_FLOOR_CHARS || allowance <= marker.length + 32) {
    return full.slice(0, allowance);
  }
  const body = allowance - marker.length;
  const head = Math.ceil(body * 0.65);
  const tail = body - head;
  return full.slice(0, head) + marker + full.slice(full.length - tail);
}

function paginate(found: readonly Found[], index: BlockIndex, options: UserMessageOptions): UserMessageList {
  const limit = Number.isFinite(options.limit)
    ? Math.max(1, Math.min(Math.floor(options.limit as number), MAX_USER_MESSAGE_LIMIT))
    : DEFAULT_USER_MESSAGE_LIMIT;
  const offset = Number.isFinite(options.offset) ? Math.max(0, Math.floor(options.offset as number)) : 0;
  const order: UserMessageOrder = options.order === 'oldest' ? 'oldest' : 'newest';
  const withText = options.withText !== false;
  const perMessageChars = Number.isFinite(options.perMessageChars)
    ? Math.max(0, Math.floor(options.perMessageChars as number))
    : USER_MESSAGE_EXCERPT_CHARS;
  const pageChars = Number.isFinite(options.maxChars)
    ? Math.max(0, Math.floor(options.maxChars as number))
    : USER_MESSAGE_PAGE_CHARS;

  const ordered = order === 'newest' ? [...found].reverse() : [...found];
  const page = ordered.slice(offset, offset + limit);
  const skeletons = page.map((entry) => skeletonOf(entry, index));
  // No text asked for means no text allocated; the entries still report their
  // true `chars`, so an index-only page is complete, just not readable.
  const allowance = withText
    ? allocateText(skeletons.map((s) => s.chars), pageChars, perMessageChars)
    : skeletons.map(() => 0);
  const messages = skeletons.map((s, i): UserMessage => ({
    seq: s.seq,
    blockId: s.blockId,
    time: s.time,
    turn: s.turn,
    step: s.step,
    chars: s.chars,
    readable: s.readable,
    substantive: s.substantive,
    attachments: s.attachments,
    onSurface: s.onSurface,
    shadowedBy: s.shadowedBy,
    text: sliceUserExcerpt(s.full, allowance[i] as number),
    truncated: (allowance[i] as number) < s.full.length,
  }));

  const nextOffset = offset + messages.length < ordered.length ? offset + messages.length : null;
  return {
    sessionId: index.sessionId,
    order,
    offset,
    limit,
    returned: messages.length,
    totalMessages: ordered.length,
    totalSubstantive: countSubstantive(ordered, index),
    nextOffset,
    withText,
    budget: {
      pageChars,
      perMessageChars,
      usedChars: messages.reduce((sum, m) => sum + m.text.length, 0),
      truncatedMessages: messages.filter((m) => m.truncated).length,
    },
    readHint: '本列表给指针与截断预览，不是原文副本：truncated 的条目用 forge_context read {seq:<seq>} 取全文；onSurface=false 只表示已被摘要遮蔽，原文仍在日志里。',
    messages,
  };
}

/** Counted over the whole log, so the header is not a page-local fact. */
function countSubstantive(found: readonly Found[], index: BlockIndex): number {
  return found.reduce((n, entry) => n + (skeletonOf(entry, index).substantive ? 1 : 0), 0);
}

/**
 * List every real user message in the session, newest first by default.
 *
 * `nextOffset` pages through the log; `withText: false` returns the index alone
 * for a session too long to read in one call.
 */
export function readUserMessages(session: Session, options: UserMessageOptions = {}): UserMessageList {
  const index = options.index ?? buildBlockIndex(session);
  return paginate(collectRealUserEvents(session), index, options);
}

/**
 * The real user messages INSIDE one span, in log order, under a span budget.
 *
 * This is what `candidates` embeds: the agent writes the summary from these, and
 * `substantiveSeqs` is the same set the review gate will demand as
 * `origin: 'user'`. The scan is by event first and only builds the block index
 * when the span really has a user node — the measured cost complaint that made
 * `readSpanUserInput` lazy applies here too.
 */
export function readSpanUserMessages(
  session: Session,
  seqs: readonly number[],
  options: UserMessageOptions = {},
): UserMessageSpanView {
  const allowed = new Set(seqs);
  const found = collectRealUserEvents(session, allowed);
  const index = options.index ?? (found.length === 0 ? null : buildBlockIndex(session));
  const skeletons = found.map((entry) => skeletonOf(entry, index as BlockIndex));
  const perMessageChars = Number.isFinite(options.perMessageChars)
    ? Math.max(0, Math.floor(options.perMessageChars as number))
    : USER_MESSAGE_EXCERPT_CHARS;
  const pageChars = Number.isFinite(options.maxChars)
    ? Math.max(0, Math.floor(options.maxChars as number))
    : USER_MESSAGE_SPAN_CHARS;
  // `withText: false` is the write-time gate's call: it wants the seq sets and
  // nothing else, so no text is allocated and `truncated` says exactly that —
  // there is more text and the caller asked not to see it.
  const allowance = options.withText === false
    ? skeletons.map(() => 0)
    : allocateText(skeletons.map((s) => s.chars), pageChars, perMessageChars);
  const messages = skeletons.map((s, i): UserMessage => ({
    seq: s.seq,
    blockId: s.blockId,
    time: s.time,
    turn: s.turn,
    step: s.step,
    chars: s.chars,
    readable: s.readable,
    substantive: s.substantive,
    attachments: s.attachments,
    onSurface: s.onSurface,
    shadowedBy: s.shadowedBy,
    text: sliceUserExcerpt(s.full, allowance[i] as number),
    truncated: (allowance[i] as number) < s.full.length,
  }));
  const substantiveSeqs = skeletons.filter((s) => s.substantive).map((s) => s.seq);
  return {
    seqs: skeletons.map((s) => s.seq),
    substantiveSeqs,
    truncatedSeqs: messages.filter((m) => m.truncated).map((m) => m.seq),
    budget: {
      pageChars,
      perMessageChars,
      usedChars: messages.reduce((sum, m) => sum + m.text.length, 0),
      truncatedMessages: messages.filter((m) => m.truncated).length,
    },
    note: '本候选区间内的真实用户消息（判据 source.kind==="user"）全员列出，按日志顺序；text 是原文开头，truncated=true 的用 forge_context read {seq} 取全文。substantiveSeqs 是必须体现为 origin=user 的 seq；只含提示句的 seq 不在此列，不得为其编造用户要求，也不得把插件注入快照当用户。',
    messages,
  };
}
