import type { SummaryDraft } from '../summary.js';

/**
 * #13: mechanical summaries for pure stale-output spans.
 *
 * Every compaction used to cost a handwritten summary, and that summary plus
 * its receipt became the next round's biggest noise source — compacting once
 * planted the next chore (measured 2026-10-20: one receipt ≈ 11k tokens).
 * For spans with no substantive user message and no task stage there is
 * nothing semantic to carry: the summary is a receipt, and receipts can be
 * generated from span facts. The draft still passes the same reviewSummary
 * gate; inherited constraints still merge in the commit path.
 *
 * 退役触发：若日后 reviewSummary 对机械草稿新增字段要求导致 build 与 gate 漂移，
 * 以 tests/mechanical-draft.test.cjs 的 end-to-end 用例报红为准——届时要么补字段，
 * 要么整体退役本模块（回到手写摘要）。
 */

/** Marks receipts written by the mechanical path, not by the agent. */
export const MECHANICAL_DRAFT_PROVIDER = 'mechanical-stale-output';

/**
 * Eligible = the span carries nothing a summary could betray:
 * no substantive user message, no task stage reference. Classification
 * `stale-output` is exactly `stageRefs.length === 0`, so eligibility is
 * checked on the underlying facts, never on the derived label.
 */
export function mechanicalDraftEligible(substantiveUserSeqs: readonly number[], stageRefCount: number): boolean {
  return substantiveUserSeqs.length === 0 && stageRefCount === 0;
}

const PATH_RE = /[A-Za-z]:[\\/][^\s"'`<>|]{2,}|(?<=\s)\/[A-Za-z0-9][A-Za-z0-9._/-]{2,}/g;

export function buildMechanicalDraft(
  seqs: readonly number[],
  blocks: ReadonlyArray<{kind: string; text: string}>,
  estimatedTokens: number,
): SummaryDraft {
  const toolResultCount = blocks.filter(b => b.kind === 'tool-result').length;
  const files = [...new Set(blocks.flatMap(b => b.text.match(PATH_RE) ?? []))].slice(0, 12);
  const first = seqs.length > 0 ? Math.min(...seqs) : 0;
  const last = seqs.length > 0 ? Math.max(...seqs) : first;
  return {
    summary: `机械摘要（stale-output 自动生成）：seq ${first}-${last} 共 ${seqs.length} 个节点（${toolResultCount} 段工具输出，约 ${estimatedTokens} tokens）。区间内无实质用户消息、无任务阶段引用，属已被后续事实取代的旧输出；本摘要不新增约束，继承约束由提交路径自动合并。需要原文时 forge_context read {seq}。`,
    files,
  };
}
