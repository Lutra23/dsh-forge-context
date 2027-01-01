import type { Field } from './state/snapshot.js';
import type { PressureReading } from './pressure.js';
import { effectiveRatio, pressureStage, workBudget } from './pressure.js';
import type { PressureStage } from './pressure.js';
export type FlowVerdictAction = 'continue' | 'pause-flow' | 'observe';
export interface FlowVerdict {
  readonly action: FlowVerdictAction;
  readonly stage: PressureStage | 'unknown';
  readonly reason: string;
}
export function capacityVerdict(reading: Field<PressureReading>): FlowVerdict {
  if (reading.state !== 'known') return { action: 'observe', stage: 'unknown', reason: `压力未知，只读观察：${reading.state === 'unavailable' ? reading.reason : '未接入'}` };
  const value = reading.value, budget = workBudget(value), stage = pressureStage(effectiveRatio(value), value.profile);
  const amounts = `当前 ${value.requestTokens} tokens；工作预算 ${budget.limit}，模型窗口 ${value.windowTokens}`;
  if (stage === 'capacity') return { action: 'pause-flow', stage, reason: `达到工作上限（${amounts}）。停止自主续跑；保留面板请求整理与本地查询，整理后须手动继续工程。` };
  if (value.profile === 'swarm' && stage !== 'ok') return { action: 'continue', stage, reason: `子代理上下文水位提醒（${amounts}）：继续当前施工；回合闭合由宿主自动尾切，也可主动整理到 ${budget.targetLow}–${budget.targetHigh} tokens。` };
  if (stage === 'prefer-tidy') return { action: 'pause-flow', stage, reason: `必须整理（${amounts}）。不再延后，暂停扩展工程，先整理；工程恢复须手动继续。` };
  if (stage === 'auto-tidy') return { action: 'continue', stage, reason: `进入整理调度区间（${amounts}），有进行中任务可短暂收尾；最迟 ${budget.preferTidy} tokens 必须整理，目标 ${budget.targetLow}–${budget.targetHigh} tokens。` };
  return { action: 'continue', stage, reason: stage === 'remind' ? `准备整理（${amounts}），${budget.autoTidy} tokens 起自动整理。` : `压力正常（${amounts}）` };
}
export function resumePolicy(): { readonly autoResumeAfterCompaction: false; readonly note: string } {
  return { autoResumeAfterCompaction: false, note: '已暂停的工程不会因整理成功自动恢复；请手动继续。' };
}
