/**
 * The Forge receipt protocol — ONE terminal line
 * `操作回执：<uuid> · <status>[ · <detail>]`.
 *
 * Display consumers require it to be the LAST line: trailing prose may be
 * quoted history ("引用到此结束" is pinned by tests/task-trace.test.cjs).
 * Closure gating asks a different question — "did this TaskAction prove it
 * landed?" — and must tolerate the tool's own advice trailer, so it scans a
 * short tail. Same protocol, two deliberately different strictness levels.
 */
const RECEIPT_LINE = /^操作回执：([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) · ([a-z-]+)(?: · (.*))?$/i;

/** The only two statuses that prove the write landed. */
export function receiptLanded(status: string): boolean {
  return status === 'committed' || status === 'completed';
}

/**
 * The LAST receipt in a result's tail, wherever the tool's advice trailer sits.
 *
 * `null` means no receipt was found at all — which is not evidence either way,
 * so callers must fall back to their own rule rather than treating it as green.
 */
export function tailReceipt(text: string, tailLines = 6): { readonly status: string; readonly suffix: string } | null {
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '').slice(-tailLines);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const match = RECEIPT_LINE.exec(lines[index] as string);
    if (match !== null) return { status: match[2] as string, suffix: match[3] ?? '' };
  }
  return null;
}

/**
 * WP2/WP4 machine-readable coordinates carried by a Forge receipt HEAD.
 *
 * The canonical form is `@<projectId>`, `#<todoSeq>`, `taskId=<id>`,
 * `node=n<N>` / `batch=b<N>` on the receipt/header line. The legacy
 * `- 工程：…（`pid`）` / `节点 `n…` · 批次 `b…`` shape must keep working too:
 * both are produced by the same host, just across different versions.
 *
 * This parser is intentionally receipt-scoped. Scanning arbitrary result prose
 * would pick up historical task rows (dozens of `taskId=` values) and source
 * code samples; only the head/tail candidate lines are considered.
 */
export interface ReceiptCoordinates {
  readonly projectId?: string;
  /** Display/Todo sequence (`#5`), NOT the host event seq. */
  readonly todoSeq?: number;
  readonly taskId?: number;
  readonly nextTaskId?: number;
  readonly nodeId?: string;
  readonly batchId?: string;
}

const RECEIPT_ANCHOR_LINE = /(?:操作回执[@：:]|@[A-Za-z0-9][A-Za-z0-9_-]*\b|\btaskId=[1-9]\d*\b|\bnextTaskId=[1-9]\d*\b|\bnode=n\d+\b|\bbatch=b\d+\b|节点 `n\d+`|批次 `b\d+`|- 工程：)/;
/** Header lines only: quoted diff/source lines (`+ node=…`) are never coordinates. */
const RECEIPT_HEADER_LINE = /^(?:操作回执|[-*>#@]|工程\s|根目录\s)/;
const CANONICAL_PROJECT = /(?:^|[\s\[({（·|：:])@([A-Za-z0-9][A-Za-z0-9_-]*)\b/g;
// Rust GetProject/CreateProject carry identity on a dedicated header bullet.
const PROJECT_ID_HEADER = /^- projectId：`([A-Za-z0-9][A-Za-z0-9_-]*)`/m;
const CANONICAL_TODO_SEQ = /(?:^|[\s\[({（·|])#([1-9]\d*)\b/g;
const CANONICAL_TASK_ID = /\btaskId=([1-9]\d*)\b/gi;
const CANONICAL_NEXT_TASK_ID = /\bnextTaskId=([1-9]\d*)\b/gi;
const CANONICAL_NODE = /\bnode=(n\d+)\b/i;
const CANONICAL_BATCH = /\bbatch=(b\d+)\b/i;
const LEGACY_PROJECT = /- 工程：.*?（`([A-Za-z0-9][A-Za-z0-9_-]*)`）/;
const LEGACY_NODE = /节点 `(n\d+)`/;
const LEGACY_BATCH = /批次 `(b\d+)`/;

function firstCapture(pattern: RegExp, text: string): string | undefined {
  pattern.lastIndex = 0;
  return pattern.exec(text)?.[1];
}

function uniqueNumber(pattern: RegExp, text: string): number | undefined {
  pattern.lastIndex = 0;
  const values = new Set<number>();
  for (const match of text.matchAll(pattern)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > 0) values.add(value);
  }
  return values.size === 1 ? [...values][0] : undefined;
}

/** Extract canonical head anchors, then legacy receipt fields, in one place. */
export function extractReceiptCoordinates(text: string): ReceiptCoordinates {
  if (text === '') return Object.freeze({});
  const lines = text.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  const head = lines.slice(0, 12), tail = lines.slice(-8);
  const ordered = [...head, ...tail.filter((line) => !head.includes(line))];
  // Rust's dedicated coordinate row owns identity, not the Todo titles below it.
  const coordinateLine = head.find((line) => /^- 坐标：/.test(line));
  const anchorLines = coordinateLine === undefined
    ? ordered.filter((line) => RECEIPT_HEADER_LINE.test(line) && RECEIPT_ANCHOR_LINE.test(line))
    : [coordinateLine];
  const anchorText = anchorLines.join('\n');
  // Legacy prose may be indented or quoted by a code fence; only a real
  // bullet/header line can author a node/batch.
  const legacyText = ordered.filter((line) => /^[-*>]\s/.test(line)).join('\n');
  const projectId = firstCapture(CANONICAL_PROJECT, anchorText)
    ?? firstCapture(PROJECT_ID_HEADER, head.join('\n'))
    ?? firstCapture(LEGACY_PROJECT, legacyText);
  const todoRaw = firstCapture(CANONICAL_TODO_SEQ, anchorText);
  const todoSeq = todoRaw === undefined ? undefined : Number(todoRaw);
  const taskId = uniqueNumber(CANONICAL_TASK_ID, anchorText);
  const nextTaskId = uniqueNumber(CANONICAL_NEXT_TASK_ID, anchorText);
  // Canonical `node=`/`batch=` stay header-scoped; legacy bullets use only
  // lines that begin as bullets, never a quoted diff.
  const nodeId = firstCapture(CANONICAL_NODE, anchorText) ?? firstCapture(LEGACY_NODE, legacyText);
  const batchId = firstCapture(CANONICAL_BATCH, anchorText) ?? firstCapture(LEGACY_BATCH, legacyText);
  return Object.freeze({
    ...(projectId === undefined ? {} : { projectId }),
    ...(todoSeq === undefined || !Number.isSafeInteger(todoSeq) || todoSeq <= 0 ? {} : { todoSeq }),
    ...(taskId === undefined ? {} : { taskId }),
    ...(nextTaskId === undefined ? {} : { nextTaskId }),
    ...(nodeId === undefined ? {} : { nodeId }),
    ...(batchId === undefined ? {} : { batchId }),
  });
}
