/**
 * One diagnostic vocabulary for both synthesis tiers.
 *
 * The foreign model / stream boundary may carry arbitrary text. A diagnostic
 * therefore never stores `error.message`, a stack, a request echo or a body:
 * only a whitelisted code, a local fixed template and an optional HTTP status.
 * This is the same projection rule the stage-note sidecar already uses.
 */

import type { NoteRoute } from './sidecar-note.js';

export interface SynthesisRoute {
  readonly provider: string;
  readonly model: string;
}

export type SynthesisPhase = 'prepare' | 'warmup' | 'review' | 'draft' | 'consume';

export type SynthesisDiagnosticCode =
  | 'WARMUP_PENDING'
  | 'WARMUP_LIMIT'
  | 'WARMUP_FAILED'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'EPIPE'
  | 'PREMATURE_CLOSE'
  | 'CONNECTION_RESET'
  | 'STREAM_ERROR'
  | 'ROUTE_COOLDOWN'
  | 'NO_ROUTE'
  | 'MODEL_FALLBACK'
  | 'REVIEW_FALLBACK'
  | 'NO_GAIN'
  | 'STALE_SNAPSHOT'
  | 'SPAN_SHADOWED'
  | 'PROTECTED_RANGE'
  | 'INVALID_SPAN'
  | 'INVALID_SUMMARY'
  | 'EVIDENCE_STALE'
  | 'ENGINE_UNAVAILABLE'
  | 'BUDGET_EXCEEDED'
  | 'BUSY'
  | 'OPERATION_CONFLICT'
  | 'UNSUPPORTED_HOST'
  | 'NEEDS_RECONCILIATION'
  | 'UNKNOWN';

export interface SynthesisDiagnostic {
  readonly code: SynthesisDiagnosticCode;
  /** Local template only; never provider text or a request echo. */
  readonly message: string;
  readonly phase: SynthesisPhase;
  readonly route?: SynthesisRoute;
  /** Only an integer in 100..599 survives the boundary. */
  readonly status?: number;
}

const MESSAGES: Readonly<Record<SynthesisDiagnosticCode, string>> = Object.freeze({
  WARMUP_PENDING: '后台合成尚未完成；本次消费不等待，已使用确定性结果。',
  WARMUP_LIMIT: '后台合成并发已达上限；本次不排队，已使用确定性结果。',
  WARMUP_FAILED: '后台合成失败；已回退到确定性结果。',
  CANCELLED: '合成已取消。',
  TIMEOUT: '合成超过时限，已停止等待。',
  EPIPE: '下游提前退出（EPIPE），后台合成已放弃。',
  PREMATURE_CLOSE: '流在结束前被关闭，后台合成已放弃。',
  CONNECTION_RESET: '流连接被重置，后台合成已放弃。',
  STREAM_ERROR: '模型流失败，保留确定性合成。',
  ROUTE_COOLDOWN: '模型路由连续失败已熔断冷却，跳过调用并保留确定性合成。',
  NO_ROUTE: '未配置模型路由，保留确定性合成。',
  MODEL_FALLBACK: '模型未产出可用正文，保留确定性合成。',
  REVIEW_FALLBACK: '模型笔记不可用，保留确定性账本。',
  NO_GAIN: '模型草稿未通过收益门，保留确定性合成。',
  STALE_SNAPSHOT: '合成期间会话表面已变化，结果未采用。',
  SPAN_SHADOWED: '候选区间已被遮蔽，需要重新取候选。',
  PROTECTED_RANGE: '所选范围包含受保护节点。',
  INVALID_SPAN: '所选范围不是可提交的连续切片。',
  INVALID_SUMMARY: '摘要为空或不满足提交条件。',
  EVIDENCE_STALE: '证据已失效，需要重新取证。',
  ENGINE_UNAVAILABLE: '宿主压缩引擎不可用。',
  BUDGET_EXCEEDED: '超出模型上下文预算。',
  BUSY: '会话正被其他压缩任务占用。',
  OPERATION_CONFLICT: '操作编号已用于不同请求。',
  UNSUPPORTED_HOST: '宿主接口不支持该操作。',
  NEEDS_RECONCILIATION: '结果不确定，需要重新读日志核对。',
  UNKNOWN: '合成失败，未分类。',
});

const SAFE_FORGE_CODES = new Set<SynthesisDiagnosticCode>([
  'SPAN_SHADOWED', 'PROTECTED_RANGE', 'INVALID_SPAN', 'EVIDENCE_STALE',
  'ENGINE_UNAVAILABLE', 'NO_GAIN', 'BUDGET_EXCEEDED', 'CANCELLED',
  'NEEDS_RECONCILIATION', 'UNSUPPORTED_HOST', 'BUSY', 'OPERATION_CONFLICT',
  'INVALID_SUMMARY', 'STALE_SNAPSHOT',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read one own data field; never invokes getters, toJSON or a revoked proxy. */
function ownData(value: unknown, key: string): unknown {
  try {
    if (!isRecord(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function statusOf(value: unknown): number | undefined {
  const status = ownData(value, 'status');
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status : undefined;
}

export function routeOf(route: NoteRoute | SynthesisRoute | undefined): SynthesisRoute | undefined {
  if (route === undefined) return undefined;
  if (typeof route.provider !== 'string' || route.provider === ''
    || typeof route.model !== 'string' || route.model === '') return undefined;
  return Object.freeze({ provider: route.provider, model: route.model });
}

export function makeDiagnostic(
  code: SynthesisDiagnosticCode,
  phase: SynthesisPhase,
  route?: NoteRoute | SynthesisRoute,
  status?: number,
): SynthesisDiagnostic {
  const normalized = routeOf(route);
  return Object.freeze({
    code,
    message: MESSAGES[code],
    phase,
    ...(normalized === undefined ? {} : { route: normalized }),
    ...(typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
      ? { status } : {}),
  });
}

/** Map an arbitrary thrown value to the safe projection, using `code`/`name` only. */
export function diagnosticOf(
  error: unknown,
  phase: SynthesisPhase,
  route?: NoteRoute | SynthesisRoute,
): SynthesisDiagnostic {
  const rawCode = ownData(error, 'code');
  const rawName = ownData(error, 'name');
  const code = typeof rawCode === 'string' ? rawCode : '';
  const name = typeof rawName === 'string' ? rawName : '';
  const status = statusOf(error);

  if (SAFE_FORGE_CODES.has(code as SynthesisDiagnosticCode)) {
    return makeDiagnostic(code as SynthesisDiagnosticCode, phase, route, status);
  }
  if (code === 'ABORT_ERR' || name === 'AbortError' || name === 'CancelledError') {
    return makeDiagnostic('CANCELLED', phase, route);
  }
  if (code === 'ETIMEDOUT' || code === 'TIMEOUT' || name === 'TimeoutError') {
    return makeDiagnostic('TIMEOUT', phase, route);
  }
  if (code === 'EPIPE') return makeDiagnostic('EPIPE', phase, route);
  if (code === 'ERR_STREAM_PREMATURE_CLOSE') return makeDiagnostic('PREMATURE_CLOSE', phase, route);
  if (code === 'ECONNRESET') return makeDiagnostic('CONNECTION_RESET', phase, route);
  return makeDiagnostic('UNKNOWN', phase, route, status);
}

export interface ReasonDiagnosticInput {
  readonly code?: string;
  readonly status?: number;
  readonly failure?: unknown;
}

/** Map a model-side fallback reason string to a local diagnostic. */
export function reasonDiagnostic(
  reason: string,
  phase: SynthesisPhase,
  route?: NoteRoute | SynthesisRoute,
  inner?: ReasonDiagnosticInput,
): SynthesisDiagnostic {
  const normalizedRoute = routeOf(route);
  if (inner?.failure !== undefined) {
    const mapped = diagnosticOf(inner.failure, phase, normalizedRoute);
    if (mapped.code !== 'UNKNOWN') return mapped;
  }
  const code = inner?.code;
  if (code === 'ABORTED' || reason === 'cancelled') return makeDiagnostic('CANCELLED', phase, normalizedRoute);
  if (code === 'TIMEOUT' || reason === 'timeout') return makeDiagnostic('TIMEOUT', phase, normalizedRoute);
  if (code === 'EPIPE') return makeDiagnostic('EPIPE', phase, normalizedRoute);
  if (code === 'ERR_STREAM_PREMATURE_CLOSE') return makeDiagnostic('PREMATURE_CLOSE', phase, normalizedRoute);
  if (code === 'ECONNRESET') return makeDiagnostic('CONNECTION_RESET', phase, normalizedRoute);
  if (reason === 'route-cooldown') return makeDiagnostic('ROUTE_COOLDOWN', phase, normalizedRoute);
  if (reason === 'no-route' || reason === 'no-runtime') return makeDiagnostic('NO_ROUTE', phase, normalizedRoute);
  if (reason === 'source-drift') return makeDiagnostic('STALE_SNAPSHOT', phase, normalizedRoute);
  if (reason === 'stream-error' || reason.startsWith('finish-')) {
    return makeDiagnostic('STREAM_ERROR', phase, normalizedRoute, inner?.status);
  }
  return makeDiagnostic('MODEL_FALLBACK', phase, normalizedRoute, inner?.status);
}

/** Bounded in-process trail for "保留诊断" without retaining prompts or errors. */
export interface DiagnosticTrailEntry {
  readonly at: string;
  readonly sessionId: string;
  readonly tier: 'T1' | 'T2';
  readonly key: string;
  readonly diagnostic: SynthesisDiagnostic;
}
