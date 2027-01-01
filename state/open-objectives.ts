import type {Session} from '@deepseek-ai/dsh-session';
import {readLedger,type LedgerEntry} from '../kernel/idempotence.js';
import type {ContextSnapshot} from './runtime-snapshot.js';
import type {Stage} from '../stages.js';
const closed=new Set(['done','completed','cancelled','skipped']);
export function readOpenObjectives(session:Session,snapshot:ContextSnapshot){
 let newest:LedgerEntry|undefined;
 for(const entries of readLedger(session.snapshotEvents()).values())for(const e of entries)if((e.metadata?.summaryBlock||e.metadata?.v2)&&(!newest||e.summarySeq>newest.summarySeq))newest=e;
 const block=newest?.metadata?.summaryBlock as {openIssues?:string[];nextAction?:string}|undefined,stage=newest?.metadata?.v2 as Stage|undefined;
 const openIssues=(block?.openIssues??stage?.facts.items.flatMap(f=>f.kind==='issue'?[f.reason]:[])??[]).filter(s=>typeof s==='string'&&s.trim()).slice(0,8);
 const nextAction=typeof block?.nextAction==='string'&&block.nextAction.trim()?block.nextAction.trim():null;
 const activeTodos=(snapshot.todos.state==='known'?snapshot.todos.value:[]).filter(t=>!closed.has(t.status)).slice(0,8).map(t=>({text:t.label,status:t.status,taskId:t.taskId??null}));
 const body=[...openIssues,...(nextAction?[`下一步：${nextAction}`]:[]),...activeTodos.map(t=>`[${t.status}] ${t.text}`)].join(' ｜ ');
 return {headline:body?`Open objectives: ${body.length>600?body.slice(0,600)+'…':body}`:'',openIssues,nextAction,activeTodos,sourceBlockId:newest?`sb:${newest.summarySeq}`:null};
}
