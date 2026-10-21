/**
 * Forge owns the preset compaction service. Reviewed authored summaries use
 * the official compactRegion transaction. Automatic model fallback stays off;
 * explicit /compact retains the stock idle-session path, under the same lock.
 */

import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import type { SummarizeResult, CompactionResult } from '@deepseek-ai/dsh-compaction-basic';
import type { Session } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import { ForgeContextError } from './errors.js';
import { summarizeWithPtlRetry } from './ptl-retry.js';
import { getSharedPanelService } from '../panel-service.js';

/** A summary the agent wrote, framed for the transaction. */
export interface AuthoredSummary {
  /** Content blocks; the kernel frames and prices these against the span. */
  readonly summary: readonly unknown[];
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly usage: unknown;
  /**
   * Ledger payload, produced by `encodeLedgerPayload`. The kernel spreads this
   * onto the durable `compaction/summary` event, which is what makes the
   * operation id recoverable after a restart.
   */
  readonly rawOutput: string;
}

/** The minimal agent shape the engine touches. */
interface CompactionAgent {
  readonly session: Session;
}

function sessionOf(agent: unknown): Session | undefined {
  if (typeof agent !== 'object' || agent === null) return undefined;
  const candidate = (agent as { session?: unknown }).session;
  return candidate === undefined ? undefined : (candidate as Session);
}

/**
 * Compaction backend for reviewed agent-authored summaries.
 *
 * Register this as the preset's compaction service INSTEAD of
 * `BasicCompactionEngine`; both claim `ctx.compaction`, and the kernel's own
 * contract allows exactly one owner.
 */
export class ForgeCompactionEngine extends BasicCompactionEngine {
  /** Authored summaries don't need llm. The explicit native path resolves it at use. */
  static override inject = ['tokenMeter', 'sessions'] as const;

  /** One-shot authored summaries, keyed by session. */
  private readonly pending = new WeakMap<Session, AuthoredSummary[]>();
  private readonly manual = new WeakSet<Session>();

  constructor(ctx: Context, config?: unknown) {
    // The stock automatic selector does not know our pins or retained constraints.
    // Only reviewed, agent-authored transactions may replace forge history.
    super(ctx, { ...(config as object ?? {}), auto: false } as never);

  }

  /**
   * Offer a summary for the next compaction of `session`.
   *
   * Returns a release function. Call it in a `finally`: a summary left behind
   * would be picked up by an unrelated later compaction of the same session.
   * The kernel's `assertCompactionInactive` lock is what keeps the window
   * between offer and consume free of a competing compaction.
   */
  offerAuthoredSummary(session: Session, summary: AuthoredSummary): () => void {
    const queue = this.pending.get(session) ?? [];
    queue.push(summary);
    this.pending.set(session, queue);
    return () => {
      const current = this.pending.get(session);
      if (current === undefined) return;
      const index = current.indexOf(summary);
      if (index >= 0) current.splice(index, 1);
      if (current.length === 0) this.pending.delete(session);
    };
  }

  /** Whether an authored summary is waiting for this session. */
  hasAuthoredSummary(session: Session): boolean {
    return (this.pending.get(session)?.length ?? 0) > 0;
  }
  override async compactNow(agent: unknown, signal: AbortSignal, sourceCommandId?: string): Promise<CompactionResult | null> {
    signal.throwIfAborted();
    const session=sessionOf(agent);
    if (!session || this.manual.has(session) || this.hasAuthoredSummary(session))
      throw new ForgeContextError('ENGINE_UNAVAILABLE','已有压缩进行中或没有会话，请待当前操作结束。',{nextAction:'report-to-user'});
    // Permission is scoped inside the host's idle reservation, not before it.
    const owner=agent as {runMaintenance?: (fn:(signal:AbortSignal)=>Promise<unknown>)=>unknown};
    if(typeof owner.runMaintenance!=='function') throw new ForgeContextError('ENGINE_UNAVAILABLE','原生 /compact 需要支持空闲维护的宿主 Agent。',{nextAction:'report-to-user'});
    const reserve=(fn:(signal:AbortSignal)=>Promise<unknown>)=>owner.runMaintenance!(async s=>{
      this.manual.add(session);
      const tidy=getSharedPanelService().automaticOf(session.id);
      tidy.pause('正在执行用户请求的原生手动压缩。');
      try{return await fn(s);} finally {this.manual.delete(session);tidy.manualFinished();}
    });
    const wrapped=new Proxy(agent as object,{get(target,key){
      if(key==='runMaintenance')return reserve;
      const value=Reflect.get(target,key,target);
      return typeof value==='function'?value.bind(target):value;
    }});
    return super.compactNow(wrapped,signal,sourceCommandId);
  }
  override async compactIfNeeded(_agent: unknown, _trigger: 'pressure' | 'context-overflow', signal?: AbortSignal): Promise<null> {
    signal?.throwIfAborted();
    return null;
  }

  /**
   * The transaction's summarization step.
   *
   * Consumes the offered summary; refuses unreviewed model fallback.
   *
   * @throws {ForgeContextError} with `ENGINE_UNAVAILABLE` when no summary was
   *   offered and no model service exists to fall back to.
   */
  override async summarize(input: unknown, agent: unknown, signal?: AbortSignal): Promise<SummarizeResult> {
    signal?.throwIfAborted();

    const session = sessionOf(agent);
    const queue = session === undefined ? undefined : this.pending.get(session);
    const authored = queue?.shift();
    if (queue !== undefined && queue.length === 0 && session !== undefined) this.pending.delete(session);
    if (authored !== undefined) {
      return {
        summary: authored.summary,
        provider: authored.provider,
        model: authored.model,
        maxTokens: authored.maxTokens,
        usage: authored.usage,
        rawOutput: authored.rawOutput,
      };
    }

    if(session && this.manual.has(session)) {
      const outcome = await summarizeWithPtlRetry((narrowed) => super.summarize(narrowed, agent, signal), input);
      if (outcome.ok) return outcome.value;
      throw new ForgeContextError('BUDGET_EXCEEDED',
        outcome.reason === 'budget'
          ? `摘要输入连续 ${outcome.attempts} 次超过模型窗口（已逐次丢弃最老 round）。请换更窄的 span。`
          : '摘要输入超过模型窗口，且输入形状无法按 round 安全缩窄。请换更窄的 span。',
        { nextAction: 'narrow-range' });
    }
    throw new ForgeContextError('ENGINE_UNAVAILABLE', '自动整理须提供已校验摘要；原生摘要模型只允许用户显式 /compact 的空闲维护调用。', {
      nextAction: 'report-to-user',
    });
  }
}
