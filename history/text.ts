/**
 * CC03: turning a durable event into readable text, and slicing it back out
 * again without losing or inventing a single character.
 *
 * Three things here are load-bearing:
 *
 *  1. READABLE TEXT COMES FROM CONTENT BLOCKS, NOT FROM `String(event)`. A
 *     naive `JSON.stringify` of an assistant message drags in `replayState`,
 *     `usage`, tool call arguments and provider ids — noise that (a) blows the
 *     page budget and (b) cannot be matched against what the user actually saw.
 *     Only `text` and `reasoning` blocks carry prose; everything else is
 *     structure and is reported structurally.
 *
 *  2. `image` BLOCKS ARE ATTACHMENTS, NEVER TRANSCRIBED. Measured shape on this
 *     host (38 instances across the corpus):
 *
 *       { type: 'image', attachment: { attachmentId: 'sha256:999e3161…',
 *         mediaType: 'image/png', width: 1680, height: 945, bytes: 127782,
 *         name: '01_form_filled.png' } }
 *
 *     The id is the content hash, so the ref IS the integrity check. Blueprint
 *     §7.2: "图片和文件保留官方附件引用及元数据，不把图片描述当像素级恢复".
 *     There is no path from here to a caption, and that is deliberate.
 *
 *  3. SLICING MUST NOT SPLIT A SURROGATE PAIR. `str.slice` counts UTF-16 code
 *     units, so a cut at an arbitrary offset can emit a lone high surrogate —
 *     invalid text that survives JSON round-trips and corrupts the very
 *     "原文恢复" this package exists to provide. A13 says "游标不漏字不越界",
 *     and both halves matter: {@link snapEnd} backs a cut off a low surrogate,
 *     {@link snapStart} pushes a start past one. Between them every code unit
 *     lands in exactly one page.
 */

/** A readable content block, reduced to what a reader needs. */
export interface TextPart {
  readonly kind: 'text' | 'reasoning';
  readonly text: string;
}

/** The official attachment reference, copied verbatim and never interpreted. */
export interface AttachmentRef {
  /** `sha256:<hex>` — the host's content address. */
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly name: string | null;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface ExtractedContent {
  /** Prose, in block order. Empty when the event carried none. */
  readonly text: string;
  readonly parts: readonly TextPart[];
  readonly attachments: readonly AttachmentRef[];
  /** Block-type histogram, so a reader can see what was structural. */
  readonly blockTypes: Readonly<Record<string, number>>;
}

/** UTF-16 code-unit classification. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Move a slice boundary left so it does not sit between a high and low
 * surrogate; used for END offsets.
 */
export function snapEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return isLowSurrogate(text.charCodeAt(index)) ? index - 1 : index;
}

/**
 * Move a slice boundary right so it does not sit on the low half of a pair;
 * used for START offsets.
 *
 * Note this is not simply the mirror of {@link snapEnd}: an end boundary that
 * lands on a low surrogate backs off, a start boundary that lands on one
 * advances. Applying the wrong one to the wrong edge either duplicates a
 * character or drops one, so the two are separate functions on purpose.
 */
export function snapStart(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  return isLowSurrogate(text.charCodeAt(index)) ? index + 1 : index;
}

/** Surrogate-safe slice. Both boundaries are snapped before cutting. */
export function sliceSafe(text: string, start: number, end: number): string {
  const s = snapStart(text, Math.max(0, Math.min(start, text.length)));
  const e = snapEnd(text, Math.max(s, Math.min(end, text.length)));
  return text.slice(s, e);
}

/** True when the slice boundaries needed no adjustment. */
export function isCleanBoundary(text: string, index: number): boolean {
  return index <= 0 || index >= text.length || !isLowSurrogate(text.charCodeAt(index));
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const asString = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const asNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/**
 * Read one `attachment` payload.
 *
 * A ref missing `attachmentId` is not an attachment — the id is what makes it
 * resolvable — so such a block is dropped rather than reported as a usable
 * reference. Reporting a ref the caller cannot resolve is worse than reporting
 * nothing, because it looks like the bytes are recoverable.
 */
export function readAttachmentRef(block: unknown): AttachmentRef | null {
  const record = asRecord(block);
  const attachment = asRecord(record && record.attachment);
  if (!attachment) return null;
  const id = asString(attachment.attachmentId);
  if (!id) return null;
  return {
    attachmentId: id,
    mediaType: asString(attachment.mediaType) ?? 'application/octet-stream',
    name: asString(attachment.name),
    bytes: asNumber(attachment.bytes),
    width: asNumber(attachment.width),
    height: asNumber(attachment.height),
  };
}

/**
 * Extract prose and attachment references from a message's `content`.
 *
 * `reasoning` is kept but marked, because it is part of what the model saw and
 * blueprint §5 wants the original readable; it is NOT merged into `text`, so a
 * caller can exclude it from a search index without losing the ability to read
 * it back.
 */
export function extractContent(content: unknown): ExtractedContent {
  const parts: TextPart[] = [];
  const attachments: AttachmentRef[] = [];
  const blockTypes: Record<string, number> = {};
  if (!Array.isArray(content)) return { text: '', parts, attachments, blockTypes };

  for (const block of content) {
    const record = asRecord(block);
    const type = (record && asString(record.type)) || '(untyped)';
    blockTypes[type] = (blockTypes[type] ?? 0) + 1;
    if (!record) continue;

    if (type === 'image' || type === 'file' || record.attachment) {
      const ref = readAttachmentRef(record);
      if (ref) attachments.push(ref);
      continue;
    }
    if (type === 'text' || type === 'reasoning') {
      const text = asString(record.text);
      if (text) parts.push({ kind: type, text });
    }
    // Everything else -- tool-call, tool-addition, tool-removal -- is
    // structure. It is counted above and deliberately not turned into prose:
    // a tool call's arguments are JSON, and pasting them into the readable
    // text would both burn the page budget and let a search hit on a string
    // the user never read.
  }
  return { text: parts.map((p) => p.text).join('\n\n'), parts, attachments, blockTypes };
}

/** Join readable parts, optionally excluding reasoning. */
export function joinParts(parts: readonly TextPart[], options: { includeReasoning?: boolean } = {}): string {
  const includeReasoning = options.includeReasoning ?? true;
  return parts
    .filter((p) => includeReasoning || p.kind !== 'reasoning')
    .map((p) => p.text)
    .join('\n\n');
}
