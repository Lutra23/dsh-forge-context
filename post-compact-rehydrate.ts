/**
 * Post-compaction rehydration (WP1).
 *
 * Measured problem: a confirmed compaction replaces the working span with
 * summaries, and the agent's next step is almost always to re-ReadCode /
 * re-GetProject just to remember WHICH files it was editing and WHICH todo it
 * was on. That re-fetch regularly costs more tokens than the compaction saved.
 *
 * This module rebuilds a small "hot context" block from facts that ALREADY
 * exist in the session — no model calls, no new state:
 *
 *   - files: the paths of this session's own `project_forge` write calls
 *     (EditCode / CreateFile / Move* / Copy*). The calls are on the surface
 *     right up to the moment they are replaced; reading their arguments back
 *     is free and exactly matches what the agent actually did.
 *   - task: the todo number and label the writes were charged to, from the
 *     same calls' `todo` argument plus the latest UpdateTodos `add` text.
 *   - pins: `forge_context pin` calls seen in the same window.
 *
 * Shapes relied on are the ones already measured in this codebase
 * (`exchange-cleanup.ts` reads the same `data.message.content` blocks):
 * an `assistant/message` carries content blocks with
 * `{type:'tool-call', name, arguments}`.
 *
 * Budget: the block is hard-capped at REHYDRATE_MAX_CHARS. Under pressure the
 * sections are dropped in reverse priority (pins first, then task, then the
 * oldest file lines) so the cap can never make the block itself a net loss.
 */

import type { Session } from '@deepseek-ai/dsh-session';
import { forgeCommandOf, isForgeTool } from './forge-surface.js';
import { extractReceiptCoordinates } from './receipt.js';

/** Hard cap on the rendered block, in characters. */
export const REHYDRATE_MAX_CHARS = 4096;
/** How many recent files survive into the block. */
export const REHYDRATE_MAX_FILES = 10;

export interface RehydrateFile {
  readonly projectId?: string | undefined;
  readonly path: string;
  readonly symbol?: string | undefined;
  readonly node?: string | undefined;
  readonly batch?: string | undefined;
}

export interface RehydrateTask {
  readonly projectId?: string | undefined;
  readonly todo?: string | number | undefined;
  readonly label?: string | undefined;
}

export interface RehydrateInput {
  readonly files?: readonly RehydrateFile[];
  readonly task?: RehydrateTask | null;
  readonly pins?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Session logs carry tool-call arguments as JSON text; fixtures may pass objects. */
function toolArgsOf(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function renderFiles(files: readonly RehydrateFile[]): string {
  const seen = new Set<string>();
  const unique: RehydrateFile[] = [];
  // Oldest last in the input; newest-first in the block.
  for (const file of [...files].reverse()) {
    if (typeof file.path !== 'string' || file.path.length === 0) continue;
    const key = `${file.path}\u0000${file.symbol ?? ''}\u0000${file.node ?? ''}\u0000${file.batch ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(file);
    if (unique.length >= REHYDRATE_MAX_FILES) break;
  }
  if (unique.length === 0) return '';
  return `- 改动文件（本会话最近 ${unique.length} 条，旧→新顺序见工程脉络）：\n` +
    unique.map((f) => {
      const detail = [
        f.symbol ? `#${f.symbol}` : '',
        f.node ? `node=${f.node}` : '',
        f.batch ? `batch=${f.batch}` : '',
      ].filter(Boolean).join(' ');
      return `  - ${f.projectId ? `[${f.projectId}] ` : ''}${f.path}${detail ? ` (${detail})` : ''}`;
    }).join('\n');
}

function renderTask(task: RehydrateTask | null | undefined): string {
  if (!task) return '';
  const bits: string[] = [];
  if (task.todo !== undefined && `${task.todo}`.length > 0) bits.push(`待办 #${task.todo}`);
  if (task.label && task.label.length > 0) bits.push(task.label);
  if (bits.length === 0) return '';
  return `- 进行中任务：${bits.join(' — ')}${task.projectId ? `（工程 ${task.projectId}）` : ''}`;
}

function renderPins(pins: readonly string[]): string {
  const clean = pins.filter((p) => typeof p === 'string' && p.length > 0);
  if (clean.length === 0) return '';
  return `- 固定内容：${clean.join('、')}`;
}

/**
 * Render the rehydrate block. Returns '' when there is nothing worth saying —
 * an empty block is worse than no block, because it still costs a header.
 */
export function buildRehydrateBlock(input: RehydrateInput): string {
  const sections = [
    { priority: 1, text: renderFiles(input.files ?? []) },
    { priority: 2, text: renderTask(input.task) },
    { priority: 3, text: renderPins(input.pins ?? []) },
  ].filter((s) => s.text.length > 0);

  if (sections.length === 0) return '';
  const header = '## 压后热上下文';
  const hint = '- 恢复姿势：按需 ReadCode/GetProject 补读，不要凭印象改文件。';

  let body = sections.map((s) => s.text).join('\n');
  if (header.length + 1 + body.length + 1 + hint.length <= REHYDRATE_MAX_CHARS) {
    return `${header}\n${body}\n${hint}`;
  }
  // Over budget: drop lowest-priority sections first (pins=3, then task=2).
  for (const priority of [3, 2]) {
    const kept = sections.filter((s) => s.priority < priority);
    body = kept.map((s) => s.text).join('\n');
    if (kept.length > 0 && header.length + 1 + body.length + 1 + hint.length <= REHYDRATE_MAX_CHARS) {
      return `${header}\n${body}\n${hint}`;
    }
  }
  // Still over budget (files alone too long): drop whole oldest lines, never
  // slice mid-line — a half path is worse than a missing one.
  const lines = sections.filter((s) => s.priority === 1)[0]?.text.split('\n') ?? [];
  while (lines.length > 2 && header.length + 1 + lines.join('\n').length + 1 + hint.length > REHYDRATE_MAX_CHARS) {
    // Drop the oldest file line (first after the section header).
    lines.splice(1, 1);
  }
  body = lines.join('\n');
  return `${header}\n${body}\n${hint}`;
}

/** toolCallId -> result text, for calls whose args omitted receipt-head fields. */
function collectResultTexts(session: Session): ReadonlyMap<string, string> {
  const texts = new Map<string, string>();
  const source = session as { readonly snapshotEvents?: () => readonly unknown[] };
  const events = typeof source.snapshotEvents === 'function' ? source.snapshotEvents() : [];
  for (const raw of events) {
    if (!isRecord(raw) || raw['type'] !== 'tool/result') continue;
    const data = isRecord(raw['data']) ? raw['data'] : undefined;
    const message = isRecord(data?.['message']) ? data['message'] : data;
    if (!isRecord(message)) continue;
    const direct = message['toolCallId'];
    const nested = isRecord(message['source']) ? message['source']['callId'] : undefined;
    const callId = typeof direct === 'string' ? direct : typeof nested === 'string' ? nested : '';
    if (callId === '') continue;
    const content = message['content'];
    const text = Array.isArray(content) ? content.filter(isRecord)
      .filter(block => block['type'] === 'text' && typeof block['text'] === 'string')
      .map(block => block['text'] as string).join('\n') : '';
    if (text !== '') texts.set(callId, text);
  }
  return texts;
}

/** Commands whose `path` argument marks a real file write. */
const WRITE_COMMANDS = new Set(['EditCode', 'CreateFile', 'MoveFile', 'MoveCode', 'CopyCode']);

/**
 * Collect rehydration facts from the surface as it stands BEFORE the compact
 * exchange, by reading back the agent's own tool calls. Pure read; the session
 * is never mutated.
 *
 * @param session - session to read.
 * @param beforeSeq - scan surface nodes strictly before this seq (the compact
 *   call itself and its result are excluded).
 */
export function collectRehydrateFacts(session: Session, beforeSeq: number): RehydrateInput {
  const files: RehydrateFile[] = [];
  const pins: string[] = [];
  let task: RehydrateTask | null = null;
  let lastAddLabel: string | undefined;
  const resultTexts = collectResultTexts(session);

  for (const seq of session.surface.nodes) {
    if (seq >= beforeSeq) break;
    const event = session.eventAt(seq);
    if (event === undefined || event.type !== 'assistant/message') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const message = isRecord(data['message']) ? data['message'] : data;
    const content = message['content'];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isRecord(block) || block['type'] !== 'tool-call') continue;
      const name = block['name'];
      const args = toolArgsOf(block['arguments']);
      const callId = block['id'];
      const receipt = extractReceiptCoordinates(typeof callId === 'string' ? resultTexts.get(callId) ?? '' : '');
      if (isForgeTool(name)) {
        const command = forgeCommandOf(name, args);
        const rawPath = args['path'];
        if (typeof command === 'string' && WRITE_COMMANDS.has(command) && typeof rawPath === 'string') {
          const projectId = (typeof args['projectId'] === 'string' ? args['projectId'] : undefined) ?? receipt.projectId;
          const hash = rawPath.indexOf('#');
          const path = hash > 0 ? rawPath.slice(0, hash) : rawPath;
          const symbol = typeof args['symbol'] === 'string' && args['symbol'].trim() !== ''
            ? args['symbol'].trim()
            : hash > 0 ? rawPath.slice(hash + 1).trim() : '';
          const node = typeof receipt.nodeId === 'string' && receipt.nodeId !== '' ? receipt.nodeId : '';
          const batch = typeof receipt.batchId === 'string' && receipt.batchId !== '' ? receipt.batchId : '';
          files.push({
            projectId,
            path,
            ...(symbol === '' ? {} : { symbol }),
            ...(node === '' ? {} : { node }),
            ...(batch === '' ? {} : { batch }),
          });
          const todo = args['todo'];
          task = {
            projectId,
            todo: typeof todo === 'string' || typeof todo === 'number' ? todo : receipt.todoSeq,
            label: lastAddLabel,
          };
        }
        if (command === 'UpdateTodos' && typeof args['add'] === 'string' && args['add'].trim().length > 0) {
          lastAddLabel = args['add'].trim();
        }
      } else if (name === 'forge_context' && args['action'] === 'pin') {
        const pin = args['blockId'] ?? args['seq'] ?? args['candidateId'];
        if (typeof pin === 'string') pins.push(pin);
      }
    }
  }
  return { files, task, pins };
}
