import { randomUUID } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
import { buildRehydrateBlock, collectRehydrateFacts } from './post-compact-rehydrate.js';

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

const pending = new WeakMap<Session, Set<string>>();
export function queueCompressionCleanup(session: Session, callId?: string): void {
  if (!callId) return;
  const set=pending.get(session)??new Set<string>();set.add(callId);
  while(set.size>128)set.delete(set.values().next().value!);
  pending.set(session,set);
}

/** Only a successful, sole compact call and its adjacent result are replaceable. */
export function cleanupCompressionExchange(session: Session, callId: string, resultSeq: number): boolean {
  const set=pending.get(session);if(!set?.delete(callId))return false;
  const lifecycle=session.snapshotEvents().findLast(e=>e.type==='compaction/start'||e.type==='compaction/end');
  if(lifecycle?.type==='compaction/start')return false;
  const nodes=[...session.surface.nodes],end=nodes.indexOf(resultSeq);if(end<1)return false;
  const callSeq=nodes[end-1]!,call=session.eventAt(callSeq),result=session.eventAt(resultSeq);
  const data=call?.data as any, rd=result?.data as any;
  const content=data?.message?.content;
  if(call?.type!=='assistant/message'||result?.type!=='tool/result'||!Array.isArray(content))return false;
  const calls=content.filter((b:any)=>b.type==='tool-call');
  if(calls.length!==1||calls[0].id!==callId||calls[0].name!=='forge_context')return false;
  const args=toolArgsOf(calls[0].arguments as unknown);
  if(typeof args['action']!=='string'||!['compact','compact_batch'].includes(args['action']))return false;
  if((rd?.message?.toolCallId??rd?.message?.source?.callId)!==callId||rd?.message?.isError)return false;
  // Preserve assistant prose/reasoning alongside a call; don't hide unrelated work.
  if(content.some((b:any)=>b.type!=='tool-call'&&(b.type!=='text'||String(b.text??'').trim())))return false;
  const text=(rd.message.content??[]).filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('');
  let receipt;try{receipt=JSON.parse(text);}catch{return false;}
  const receipts=receipt.outcomes?.map((o:any)=>o.receipt)??[receipt.receipt];
  if(!receipts.length||receipt.failure||receipt.remainingOperationIds?.length||
      receipts.some((r:any)=>r?.status!=='committed'||r?.durability!=='confirmed'))return false;
  const rehydrate=buildRehydrateBlock(collectRehydrateFacts(session, callSeq));
  const compactText='上下文整理已确认；operationId：'+receipts.map((r:any)=>r.operationId).join(', ')+'。摘要已在上下文中；完整回执用 forge_context receipt 查询。'+(rehydrate?'\n\n'+rehydrate:'');
  session.append('user/message',{id:randomUUID(),role:'user',source:{kind:'forge-context-retired'},content:[{type:'text',text:compactText}]},
    {sourceEventSeqs:[callSeq,resultSeq],surfaceOp:{op:'replace',startSeq:callSeq,endSeq:resultSeq}});
  return true;
}
