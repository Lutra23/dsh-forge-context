/**
 * T2 model draft: an opt-in alternative to the deterministic mechanical draft.
 *
 * T1 already owns a bounded, tool-free model call per closed stage
 * (`sidecar-note.ts`, route from `stageNote.route`). T2 had none — its summary
 * text is authored by the agent, and the event records `model: 'agent-authored'`
 * to say so. This module gives T2 the same shape of knob: when `t2.enabled` and
 * `t2.route` are set in `~/.dsh/forge-context-livefold.config.json`, the draft
 * body is written by that model instead.
 *
 * Failure is always silent and total: any error, timeout, abort or empty output
 * returns `undefined`, and the caller keeps the deterministic draft. A model
 * draft must never be the reason a compaction cannot land.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NoteRuntime } from './sidecar-note.js';
import { consumeBoundedText } from './bounded-stream.js';
import { makeDiagnostic } from './synthesis-diagnostics.js';
import { DIARY_VERDICT_PROMPT_LINES, parseDiaryVerdictSection, type DiaryVerdict } from './diary-verdict.js';
import { RouteBreaker, sharedRouteBreaker } from './route-breaker.js';
import { readCachedConfigFile } from './live-options.js';
import { sliceSafe, snapEnd, snapStart } from './history/text.js';

export const T2_CONFIG_PATH = join(homedir(), '.dsh', 'forge-context-livefold.config.json');

export interface T2DraftOptions {
  readonly enabled: boolean;
  readonly provider: string;
  readonly model: string;
  readonly fallbackRoute?: { readonly provider: string; readonly model: string };
  readonly reasoningEffort: string | undefined;
  readonly timeoutMs: number;
  readonly maxOutputTokens: number;
  readonly maxInputChars: number;
}

const FALLBACK: T2DraftOptions = {
  enabled: false, provider: '', model: '', reasoningEffort: undefined,
  timeoutMs: 60_000, maxOutputTokens: 16_384, maxInputChars: 120_000,
};

const positive = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;

/** Read `t2` out of the shared live-fold override; absent/garbage means off. */
export function readT2DraftOptions(path: string = T2_CONFIG_PATH): T2DraftOptions {
  const parsed = readCachedConfigFile(path);
  if (parsed === undefined) return FALLBACK;
  const t2 = parsed['t2'];
  if (typeof t2 !== 'object' || t2 === null || Array.isArray(t2)) return FALLBACK;
  const block = t2 as Record<string, unknown>;
  const route = block['route'];
  const routeRecord = typeof route === 'object' && route !== null && !Array.isArray(route)
    ? (route as Record<string, unknown>) : undefined;
  const provider = typeof routeRecord?.['provider'] === 'string' ? routeRecord['provider'].trim() : '';
  const model = typeof routeRecord?.['model'] === 'string' ? routeRecord['model'].trim() : '';
  const fb = block['fallbackRoute'];
  const fbRecord = typeof fb === 'object' && fb !== null && !Array.isArray(fb)
    ? (fb as Record<string, unknown>) : undefined;
  const fbProvider = typeof fbRecord?.['provider'] === 'string' ? fbRecord['provider'].trim() : '';
  const fbModel = typeof fbRecord?.['model'] === 'string' ? fbRecord['model'].trim() : '';
  const fallbackRoute = fbProvider !== '' && fbModel !== '' ? { provider: fbProvider, model: fbModel } : undefined;
  return {
    enabled: block['enabled'] === true && provider !== '' && model !== '',
    provider,
    model,
    ...(fallbackRoute === undefined ? {} : { fallbackRoute }),
    reasoningEffort: typeof block['reasoningEffort'] === 'string' ? block['reasoningEffort'] : undefined,
    timeoutMs: positive(block['timeoutMs'], FALLBACK.timeoutMs),
    maxOutputTokens: positive(block['maxOutputTokens'], FALLBACK.maxOutputTokens),
    maxInputChars: positive(block['maxInputChars'], FALLBACK.maxInputChars),
  };
}

const SYSTEM_PROMPT = [
  '你是上下文压缩器。把给定的会话片段（含对话转录 transcript、终态事实 terminal、焦点 hint 与前代笔记 parentNotes）压成一份高密度的中文工程交接摘要，使后续模型无需重读原文即可无缝接续。',
  '按内容重点保留：1.核心结论与当前进展；2.已定决策及原因；3.关键实体（文件路径、符号、任务号、命令/验证范围）；4.真实未决项与明确下一步。',
  '严格约束：不新增原文没有的约束，不照抄大段代码/日志或用户长原话，不写标题（如 **Planning...**）或元评价，不复述 terminal 里已列出的逐字文件清单。',
  '篇幅随信息密度控制在 200~1800 字（不超过 3200 字），只输出摘要正文。',
].join('') + '\n' + DIARY_VERDICT_PROMPT_LINES.join('\n');

/** Narrow a chunk to visible text deltas, skipping thinking/reasoning/metadata chunks. */
function textOfChunk(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  if (typeof chunk !== 'object' || chunk === null) return '';
  const record = chunk as Record<string, unknown>;
  const type = record['type'];
  if (typeof type === 'string') {
    if (type !== 'text-delta' && type !== 'text' && type !== 'output_text_delta') return '';
    return typeof record['text'] === 'string' ? record['text']
      : typeof record['delta'] === 'string' ? record['delta'] : '';
  }
  for (const key of ['text', 'delta', 'content', 'output']) {
    const value = record[key];
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map(part => (typeof part === 'string' ? part
        : (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string'
          ? String((part as { text: string }).text) : ''))).join('');
    }
  }
  return '';
}

export interface T2DraftDetailed {
  readonly text?: string;
  readonly diagnostic?: import('./synthesis-diagnostics.js').SynthesisDiagnostic;
  readonly diaryVerdict?: DiaryVerdict;
  readonly truncated?: boolean;
}

const MAX_DRAFT_CHARS = 5_000;
const HEAD_DRAFT_CHARS = 3_300;
const TAIL_DRAFT_CHARS = 1_500;
const BOUNDARY_WINDOW = 240;
const TRUNCATION_MARK = '\n…（中段因长度上限省略）…\n';

function truncateDraft(text: string): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= MAX_DRAFT_CHARS) return { text, truncated: false };
  let headEnd = snapEnd(text, HEAD_DRAFT_CHARS);
  const headFloor = Math.max(0, headEnd - BOUNDARY_WINDOW);
  let headBoundary = -1;
  for (const token of ['\n', '。', '！', '？', '；', '. ']) {
    const found = text.lastIndexOf(token, headEnd);
    if (found >= headFloor) headBoundary = Math.max(headBoundary, found + token.length);
  }
  if (headBoundary > 0) headEnd = snapEnd(text, headBoundary);

  const tailFloor = Math.max(headEnd + 1, text.length - TAIL_DRAFT_CHARS);
  let tailStart = snapStart(text, Math.min(tailFloor, text.length - 1));
  const nextNewline = text.indexOf('\n', tailStart);
  if (nextNewline >= 0 && nextNewline - tailStart <= BOUNDARY_WINDOW) {
    tailStart = snapStart(text, nextNewline + 1);
  }
  if (tailStart <= headEnd) tailStart = snapStart(text, Math.min(headEnd + 1, text.length - 1));
  return {
    text: `${sliceSafe(text, 0, headEnd)}${TRUNCATION_MARK}${sliceSafe(text, tailStart, text.length)}`,
    truncated: true,
  };
}

const ROUTE_FAILURE_CODES = new Set(['TIMEOUT', 'STREAM_ERROR', 'EPIPE', 'PREMATURE_CLOSE', 'CONNECTION_RESET', 'UNKNOWN']);
const isRouteFailure = (detail: T2DraftDetailed): boolean => {
  const code = detail.diagnostic?.code;
  return code !== undefined && ROUTE_FAILURE_CODES.has(code);
};

/**
 * Ask the configured T2 model for a draft body with bounded, non-waiting
 * consumption. The old wrapper keeps its `string | undefined` contract; the
 * detailed form returns a safe diagnostic instead of erasing the reason.
 */
export async function draftWithModelDetailed(
  runtime: NoteRuntime | undefined,
  options: T2DraftOptions,
  input: { readonly sessionId: string; readonly text: string; readonly signal?: AbortSignal },
  breaker: RouteBreaker = sharedRouteBreaker,
): Promise<T2DraftDetailed> {
  const primaryRoute = { provider: options.provider, model: options.model };
  if (!options.enabled) {
    return { diagnostic: makeDiagnostic('NO_ROUTE', 'draft', primaryRoute) };
  }
  if (runtime === undefined) {
    return { diagnostic: makeDiagnostic('NO_ROUTE', 'draft', primaryRoute) };
  }
  if (input.signal?.aborted === true) {
    return { diagnostic: makeDiagnostic('CANCELLED', 'draft', primaryRoute) };
  }
  const body = input.text.slice(0, options.maxInputChars);
  if (body.trim() === '') {
    return { diagnostic: makeDiagnostic('MODEL_FALLBACK', 'draft', primaryRoute) };
  }
  const alt = options.fallbackRoute;
  const altRoute = alt !== undefined && (alt.provider !== primaryRoute.provider || alt.model !== primaryRoute.model)
    ? alt : undefined;
  const primaryOpen = !breaker.canAttempt(primaryRoute);
  const altOpen = altRoute !== undefined && !breaker.canAttempt(altRoute);
  if (primaryOpen && (altRoute === undefined || altOpen)) {
    return { diagnostic: makeDiagnostic('ROUTE_COOLDOWN', 'draft', primaryRoute) };
  }
  const runOnce = async (target: { readonly provider: string; readonly model: string }): Promise<T2DraftDetailed> => {
    const streamed = await consumeBoundedText({
      open: (signal) => runtime.stream({
        provider: target.provider,
        model: target.model,
        messages: [{ content: body }],
        system: SYSTEM_PROMPT,
        maxTokens: options.maxOutputTokens,
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        signal,
        sessionId: input.sessionId,
        purpose: 'compaction',
      }),
      signal: input.signal,
      timeoutMs: options.timeoutMs,
      maxChars: 16_000,
      textOf: textOfChunk,
      route: target,
    });
    if (!streamed.ok) {
      return {
        diagnostic: streamed.reason === 'tool-call'
          ? makeDiagnostic('MODEL_FALLBACK', 'draft', target)
          : streamed.diagnostic,
      };
    }
    const parsed = parseDiaryVerdictSection(streamed.text);
    const trimmed = parsed.bodyText.trim();
    if (trimmed === '') {
      return { diagnostic: makeDiagnostic('MODEL_FALLBACK', 'draft', target) };
    }
    const draft = truncateDraft(trimmed);
    return {
      text: draft.text,
      ...(parsed.diaryVerdict === undefined ? {} : { diaryVerdict: parsed.diaryVerdict }),
      ...(streamed.truncated || draft.truncated ? { truncated: true } : {}),
    };
  };
  type Attempt = { readonly attempted: boolean; readonly detail: T2DraftDetailed };
  const attempt = async (target: { readonly provider: string; readonly model: string }): Promise<Attempt> => {
    if (!breaker.tryAcquire(target)) {
      return {
        attempted: false,
        detail: { diagnostic: makeDiagnostic('ROUTE_COOLDOWN', 'draft', target) },
      };
    }
    let detail: T2DraftDetailed;
    try {
      detail = await runOnce(target);
    } catch (error) {
      breaker.releaseProbe(target);
      throw error;
    }
    if (detail.text !== undefined) {
      breaker.recordSuccess(target);
    } else if (isRouteFailure(detail)) {
      breaker.recordFailure(target);
    } else {
      breaker.releaseProbe(target);
    }
    return { attempted: true, detail };
  };

  const firstRoute = primaryOpen && altRoute !== undefined ? altRoute : primaryRoute;
  const first = await attempt(firstRoute);
  if (first.detail.text !== undefined) return first.detail;
  const mayRetryAlt = !primaryOpen && firstRoute === primaryRoute
    && altRoute !== undefined && input.signal?.aborted !== true
    && (isRouteFailure(first.detail) || !first.attempted)
    && breaker.canAttempt(altRoute);
  if (!mayRetryAlt) return first.detail;
  const second = await attempt(altRoute);
  return second.detail;
}

/**
 * Compatibility wrapper: off/failed/empty all resolve to `undefined`, exactly
 * as before. New callers that need the reason use `draftWithModelDetailed`.
 */
export async function draftWithModel(
  runtime: NoteRuntime | undefined,
  options: T2DraftOptions,
  input: { readonly sessionId: string; readonly text: string; readonly signal?: AbortSignal },
): Promise<string | undefined> {
  return (await draftWithModelDetailed(runtime, options, input)).text;
}
