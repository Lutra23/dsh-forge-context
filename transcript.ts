import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import { forgeCommandOf, forgeQueryTarget, isForgeTool } from './forge-surface.js';

const RECALL_KINDS = new Set([
  'memo-recall',
  'memo-recall-pulse',
  'memo-recall-retired',
]);

const NOISE_KINDS = new Set([
  'forge-task-context-retired',
  'forge-context-retired',
  'forge-context-notice',
  'forge-context-auto',
  'forge-context-request',
  'time-context',
  'model-selection',
  'forge-progress',
  'forge-task-context',
]);

const CALL_ARG_KEYS = ['command', 'taskAction', 'taskId', 'projectId', 'path', 'from', 'to', 'workdir', 'query', 'reason', 'description', 'symbol', 'target', 'action', 'script_path', 'blockId', 'candidateId'] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function eventText(event: SessionEvent | undefined): string {
  if (!event) return '';
  const data = asRecord(event.data);
  if (!data) return '';
  const msg = asRecord(data['message']) ?? data;
  const content = msg['content'];
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type?: string; text?: string } => asRecord(b) !== undefined && b['type'] === 'text' && typeof b['text'] === 'string')
    .map((b) => b.text as string)
    .join('\n')
    .trim();
}

function clipMid(raw: string, maxChars: number, seq: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const half = Math.max(40, Math.floor((maxChars - 40) / 2));
  const tail = Math.max(40, maxChars - 40 - half);
  return `${trimmed.slice(0, half)}\n[…省略 #${seq} 中段，共 ${trimmed.length} 字…]\n${trimmed.slice(-tail)}`;
}

function compactShellResult(raw: string, maxChars: number, seq: number): string {
  const cleaned = raw
    .replace(/\[tracking:[^\]]*\]/g, '')
    .replace(/\[evidence:[^\]]*\]/g, '')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return clipMid(cleaned, maxChars, seq);
}

interface TranscriptPart {
  readonly seq: number;
  readonly priority: number; // 1 = core dialogue/checkpoint, 2 = tool intent/call, 3 = tool result/runtime
  readonly header: string;
  readonly body: string;
}

export interface BuiltTranscript {
  readonly text: string;
  readonly userCount: number;
  readonly assistantCount: number;
  readonly truncated: boolean;
}

export function buildT2Transcript(
  session: Pick<Session, 'eventAt'>,
  seqs: readonly number[],
  maxChars = 120_000,
): BuiltTranscript {
  const parts: TranscriptPart[] = [];
  let userCount = 0;
  let assistantCount = 0;
  let hasPrimary = false;

  for (const seq of seqs) {
    const event = session.eventAt(seq);
    if (!event) continue;
    const data = asRecord(event.data);
    if (!data) continue;

    if (event.type === 'user/message') {
      const source = asRecord(data['source']);
      const kind = typeof source?.['kind'] === 'string' ? source['kind'] : '';
      if (RECALL_KINDS.has(kind) || NOISE_KINDS.has(kind)) continue;
      const raw = eventText(event);
      if (!raw) continue;
      if (kind === 'user') {
        userCount += 1;
        hasPrimary = true;
        parts.push({ seq, priority: 1, header: `[#${seq} 用户]`, body: clipMid(raw, 2000, seq) });
      } else if (kind === 'compact-checkpoint') {
        hasPrimary = true;
        parts.push({ seq, priority: 1, header: `[#${seq} 前代摘要]`, body: clipMid(raw, 2400, seq) });
      } else {
        parts.push({ seq, priority: 3, header: `[#${seq} ${kind || 'context'}]`, body: clipMid(raw, 800, seq) });
      }
      continue;
    }

    if (event.type === 'assistant/message') {
      const msg = asRecord(data['message']) ?? data;
      const content = Array.isArray(msg['content']) ? msg['content'] : [];
      const textBlocks = content
        .filter((b): b is { type?: string; text?: string } => asRecord(b) !== undefined && b['type'] === 'text' && typeof b['text'] === 'string')
        .map((b) => (b.text as string).trim())
        .filter(Boolean);
      if (textBlocks.length > 0) {
        assistantCount += 1;
        hasPrimary = true;
        parts.push({ seq, priority: 1, header: `[#${seq} 助手]`, body: clipMid(textBlocks.join('\n'), 2200, seq) });
      }
      const reasoningBlocks = content
        .filter((b): b is { type?: string; text?: string } => asRecord(b) !== undefined
          && (b['type'] === 'reasoning' || b['type'] === 'thinking') && typeof b['text'] === 'string')
        .map((b) => (b.text as string).trim())
        .filter(Boolean);
      if (reasoningBlocks.length > 0) {
        parts.push({ seq, priority: 2, header: `[#${seq} 推理]`, body: clipMid(reasoningBlocks.join('\n'), 700, seq) });
      }
      const calls: string[] = [];
      for (const block of content) {
        const b = asRecord(block);
        if (!b || b['type'] !== 'tool-call' || typeof b['name'] !== 'string') continue;
        let args: Record<string, unknown> = {};
        try {
          const parsed = typeof b['arguments'] === 'string' ? JSON.parse(b['arguments']) : b['arguments'];
          args = asRecord(parsed) ?? {};
        } catch {
          args = {};
        }
        const summaryArgs: Record<string, unknown> = {};
        for (const k of CALL_ARG_KEYS) {
          if (args[k] !== undefined && args[k] !== '') summaryArgs[k] = args[k];
        }
        if (b['name'] === 'forge_query') {
          const target = forgeQueryTarget(args['code']);
          if (target) summaryArgs['target'] = target;
        }
        if (isForgeTool(b['name'])) {
          const cmd = forgeCommandOf(b['name'], args);
          if (cmd && summaryArgs['command'] === undefined) summaryArgs['command'] = cmd;
        }
        calls.push(`${b['name']} ${JSON.stringify(summaryArgs)}`.slice(0, 320));
      }
      if (calls.length > 0) {
        hasPrimary = true;
        parts.push({ seq, priority: 2, header: `[#${seq} 调用]`, body: calls.join('\n') });
      }
      continue;
    }

    if (event.type === 'tool/result') {
      const raw = eventText(event);
      if (!raw) continue;
      const msg = asRecord(data['message']) ?? data;
      const failed = msg['isError'] === true || data['isError'] === true
        || msg['incomplete'] === true || data['incomplete'] === true;
      hasPrimary = true;
      parts.push({
        seq,
        priority: 3,
        header: `[#${seq} 结果${failed ? '·失败' : ''}]`,
        body: compactShellResult(raw, failed ? 1400 : 650, seq),
      });
    }
  }

  // Fallback for synthetic/snapshot-only spans (e.g. only runtime-context nodes).
  const active = hasPrimary ? parts.filter((p) => p.priority <= 2 || p.header.includes('结果')) : parts;
  const renderList = (items: readonly TranscriptPart[]): string =>
    items.map((p) => `${p.header}\n${p.body}`).join('\n\n');

  let selected = [...active];
  let text = renderList(selected);
  let truncated = false;

  if (text.length > maxChars) {
    truncated = true;
    // Squeeze bulky tool results first while keeping every result represented.
    for (const target of [320, 180]) {
      if (text.length <= maxChars) break;
      selected = selected.map((p) => (p.priority === 3 && p.body.length > target
        ? { ...p, body: clipMid(p.body, target, p.seq) } : p));
      text = renderList(selected);
    }
    // Still over: keep all dialogue/calls plus head-tail results instead of dropping all mid results.
    if (text.length > maxChars) {
      const results = selected.filter((p) => p.priority === 3);
      if (results.length > 8) {
        const keep = new Set<number>();
        results.slice(0, 2).forEach((p) => keep.add(p.seq));
        results.slice(-6).forEach((p) => keep.add(p.seq));
        selected = selected.filter((p) => p.priority <= 2 || keep.has(p.seq));
        text = renderList(selected);
      }
    }
  }
  if (text.length > maxChars) {
    // Keep opening + recent dialogue/calls within budget.
    const head: TranscriptPart[] = [];
    const tail: TranscriptPart[] = [];
    let budget = maxChars - 80;
    for (let i = 0; i < selected.length && head.length < 6; i += 1) {
      const item = selected[i]!;
      const block = `${item.header}\n${item.body}\n\n`;
      if (block.length <= budget / 3) {
        head.push(item);
        budget -= block.length;
      } else break;
    }
    for (let i = selected.length - 1; i >= head.length; i -= 1) {
      const item = selected[i]!;
      const block = `${item.header}\n${item.body}\n\n`;
      if (block.length <= budget) {
        tail.unshift(item);
        budget -= block.length;
      } else break;
    }
    text = [renderList(head), '[…中间轮次因输入预算省略；原始节点仍可通过 read/search 取回…]', renderList(tail)]
      .filter(Boolean)
      .join('\n\n');
    if (text.length > maxChars) text = text.slice(0, maxChars);
  }

  return { text, userCount, assistantCount, truncated };
}

/** T1 sidecar-note evidence transcript: same recall-free evidence body sized for one closed stage. */
export function buildT1Transcript(
  session: Pick<Session, 'eventAt'>,
  seqs: readonly number[],
  maxChars = 60_000,
): BuiltTranscript {
  return buildT2Transcript(session, seqs, maxChars);
}

export function assistantFallbackNote(
  session: Pick<Session, 'eventAt'>,
  seqs: readonly number[],
  maxChars = 1200,
): string {
  const replies: string[] = [];
  for (let i = seqs.length - 1; i >= 0 && replies.length < 4; i -= 1) {
    const seq = seqs[i]!;
    const event = session.eventAt(seq);
    if (!event || event.type !== 'assistant/message') continue;
    const raw = eventText(event);
    if (!raw) continue;
    const flat = raw.replace(/\s+/g, ' ').trim();
    if (!flat) continue;
    replies.unshift(`#${seq}: ${flat}`);
  }
  if (replies.length === 0) return '';
  const joined = replies.join(' ｜ ');
  return joined.length <= maxChars ? `助手结论摘录：${joined}` : `助手结论摘录：${joined.slice(0, maxChars - 1)}…`;
}
