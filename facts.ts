import type {Session} from '@deepseek-ai/dsh-session';
import {extractReceiptCoordinates,receiptLanded,tailReceipt} from './receipt.ts';
import {forgeCommandOf,forgeQueryTarget,isForgeTool} from './forge-surface.ts';

import {createHash} from 'node:crypto';
function normalizeWorkdir(value:unknown):string{
  const raw=typeof value==='string'?value.trim():'';
  if(raw==='')return '';
  const slashed=raw.replace(/\\/g,'/').replace(/^(?:\.\/)+/,'');
  if(slashed===''||slashed==='.')return '';
  const root=slashed==='/'||/^[A-Za-z]:\/$/.test(slashed)?slashed:slashed.replace(/\/+$/,'');
  return root.replace(/^([A-Za-z]):/,(_,drive:string)=>`${drive.toLowerCase()}:`);
}
function invocationKey(tool:string,args:Record<string,unknown>){const str=(s:unknown)=>typeof s==='string'?s:'';const cmd=str(args.command),script=str(args.script_path);return cmd.trim()||script.trim()?createHash('sha256').update(JSON.stringify([tool,cmd,script,normalizeWorkdir(args.workdir)])).digest('hex'):undefined;}
type Ref = {seq:number;callSeq?:number;invocationKey?:string};
export type FileOrigin = 'created' | 'existing';
export type Fact = Ref & (
  | {kind:'user'|'reply'; text:string}
  | {kind:'file'; project:string; path:string; action:string; node:string; batch:string; from?:string; to?:string; origin?:FileOrigin; reason?:string; symbol?:string}
  | {kind:'task'; project:string; task:string; action:string}
  | {kind:'shell'; command:string; exit:number|null; output:string; project?:string; task?:string}
  | {kind:'probe'; tool:string; target:string; detail?:string}
  | {kind:'issue'; tool:string; task:string; project:string; reason:string; path?:string}
);
export type FactConstraint = {seq:number;text:string};
export type SpanFacts = {items:Fact[]; pendingShells?:{callSeq:number;invocationKey:string}[]; sourceSeqs?:number[]; constraints?:FactConstraint[]};
const writes = new Set(['EditCode','ResolveEdit','CreateFile','RemoveFile','MoveFile','MoveCode','CopyCode','Rollback']);
const shells = new Set(['forge_bash','bash','pwsh']);
const probes = new Set(['forge_read','forge_query','code_searcher']);
const line = (v:unknown) => typeof v==='string' ? v.split(/\r?\n/,1)[0] : '';
const clipFlat = (v:unknown, limit:number) => typeof v==='string' ? v.replace(/\s+/g,' ').trim().slice(0,limit) : '';
const failedTestSummary=(lines:readonly string[]):string|undefined=>lines.find(value=>
  /^(?:ℹ|#)?\s*fail\s+([1-9]\d*)$/i.test(value)
  || /^(?:Tests?|Test Suites?):\s+.*\b([1-9]\d*)\s+failed\b/i.test(value)
  || /^===+\s+.*\b([1-9]\d*)\s+failed\b.*===+$/i.test(value));

/**
 * One ordered visit to the selected events. The host receipt, not echoed source
 * or an old task board, proves a write.
 *
 * File facts keep BOTH paths of a full-file MoveFile (`from` and `to`). The
 * destination stays in `path` for compatibility; a later net-state reducer would
 * otherwise see old and new paths as two unrelated files. Shell/issue facts also
 * retain their task identity and invocation key so a later red-to-green rerun can
 * be proved across stage generations instead of guessed from display prose.
 */
export function extractFacts(session:Pick<Session,'eventAt'>, seqs:readonly number[]):SpanFacts {
  const items:Fact[]=[];
  const calls=new Map<string,{callSeq:number;tool:string; args:Record<string,unknown>}>();
  let lastProject='';
  for(const seq of seqs){
    const e=session.eventAt(seq); if(!e) throw new Error(`Missing source #${seq}`);
    const data=e.data as Record<string,any>, msg=data.message??data;
    const content=Array.isArray(msg.content)?msg.content:[];
    const text=content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n');
    if(e.type==='user/message' && data.source?.kind==='user') items.push({kind:'user',seq,text});
    if(e.type==='assistant/message'){
      if(text) items.push({kind:'reply',seq,text});
      for(const b of content) if(b.type==='tool-call' && b.id){
        let args; try {args=typeof b.arguments==='string'?JSON.parse(b.arguments):b.arguments;} catch {args=null;}
        calls.set(b.id,{callSeq:seq,tool:b.name,args:args??{}});
      }
    }
    if(e.type!=='tool/result') continue;
    const id=msg.toolCallId??msg.source?.callId, call=calls.get(id); if(!call) continue;
    calls.delete(id); const {tool,args}=call;
    const forge=isForgeTool(tool), coords=forge?extractReceiptCoordinates(text):{};
    const errored=Boolean(msg.isError||data.isError||msg.incomplete||data.incomplete);
    const explicitProject=args.projectId??coords.projectId;
    const project=String(explicitProject??(forge&&errored&&lastProject!==''?lastProject:''));
    if(project!=='')lastProject=project;
    const task=String(coords.taskId??args.taskId??args.todo??'');
    const action=forgeCommandOf(tool,args);
    const landed=forge&&!errored&&receiptLanded(tailReceipt(text)?.status??'');
    const invocation=invocationKey(tool,args);
    let issueReason:string|undefined;
    if(tool==='forge_bash'&&args.run_in_background===true&&!errored){
      items.push({kind:'probe',seq,tool,target:'background:'+line(args.command).slice(0,60)});continue;
    }
    if(shells.has(tool)){
      const marker=/\[exit code: (-?\d+)\]\s*$/.exec(text);
      const rawLines=text.split(/\r?\n/).map((s:string)=>s.trim()).filter(Boolean);
      const interrupted=rawLines.some((s:string)=>/^(?:\[sandbox: [^\]]+\]|\[timedOut:\s*true\]|\[timed out after \d+ms\])$/i.test(s));
      let exit=marker?Number(marker[1]):tool==='pwsh'&&!msg.isError&&!msg.incomplete&&!data.incomplete&&!interrupted?0:null;
      const lines=text.split(/\r?\n/).map((s:string)=>s.trim()).filter((s:string)=>s&&!/^\[(?:tracking:|evidence:|@|exit code:|stdout\]|stderr\]|untracked\])/.test(s));
      const failedSummary=exit===0&&!errored?failedTestSummary(lines):undefined;
      if(failedSummary!==undefined)exit=1;
      if(failedSummary!==undefined)issueReason=`exit=0 但测试摘要含失败: ${failedSummary}`;
      const counts=exit===0?lines.filter((s:string)=>/^(?:ℹ|#)?\s*(?:tests|pass|fail|skipped)\s+\d+$/.test(s)):[];
      const errorLine=exit!==0?lines.find((s:string)=>/error|exception|failed|assert|not found|cannot|enoent|eacces|typeerror|referenceerror/i.test(s)):undefined;
      const outputBody=failedSummary!==undefined?`${failedSummary}${errorLine!==undefined?` | ${errorLine}`:''}`:counts.length?counts.slice(-4).join(' / '):lines.slice(-4).join(' / ');
      const output=outputBody.slice(-420);
      items.push({kind:'shell',seq,callSeq:call.callSeq,invocationKey:invocation,command:line(args.command).slice(0,80),exit,output,
        ...(project===''?{}:{project}),...(task===''?{}:{task})});
      if(exit===0&&!errored) continue;
    } else if(landed && (tool==='forge_edit'||tool==='project_forge')&&writes.has(action)){
      const from=String(args.from??args.source??'');
      const to=String(args.to??args.destination??'');
      const path=String(args.to??args.destination??args.path??args.from??args.source??'');
      const reason=clipFlat(args.reason,180);
      const symbol=clipFlat(args.symbol??(path.includes('#')?path.split('#').slice(1).join('#'):''),120);
      items.push({kind:'file',seq,project,path,action,node:coords.nodeId??'',batch:coords.batchId??'',
        ...(from===''?{}:{from}),...(to===''?{}:{to}),
        ...(reason===''?{}:{reason}),...(symbol===''?{}:{symbol})});continue;
    } else if(landed&&tool==='project_forge'&&action==='TaskAction'){
      items.push({kind:'task',seq,callSeq:call.callSeq,project,task,action:String(args.taskAction??'')});continue;
    } else if(!errored && probes.has(tool)){
      const detail=clipFlat(text,260);
      items.push({kind:'probe',seq,tool,target:tool==='forge_query'?forgeQueryTarget(args.code):String(args.path??args.query??''),
        ...(detail===''?{}:{detail})});continue;
    } else if(!errored && !(tool==='forge_edit'||tool==='project_forge'&&action==='TaskAction'))continue;
    const issuePath=String(args.to??args.destination??args.path??args.from??args.source??'');
    items.push({kind:'issue',seq,tool,project,task,reason:issueReason??line(text.trim()).slice(0,240),
      ...(issuePath===''?{}:{path:issuePath}),...(invocation===undefined?{}:{invocationKey:invocation})});
  }
  const pendingShells=[...calls.values()].flatMap(c=>{const key=shells.has(c.tool)?invocationKey(c.tool,c.args):undefined;return key?[{callSeq:c.callSeq,invocationKey:key}]:[];});
  return {items,sourceSeqs:[...seqs],...(pendingShells.length?{pendingShells}:{})};
}
