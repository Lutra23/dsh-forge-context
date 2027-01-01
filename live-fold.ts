import {appendFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import type {Session,SessionEvent} from '@deepseek-ai/dsh-session';
import {StageMarks,type StageMark} from './stage-marks.js';
import {createStageReviewer} from './stage-review.js';
import type {NoteRuntime} from './sidecar-note.js';
import type {LiveOptions} from './live-options.js';
import {estimateContentTokens} from './content-tokens.js';
import {prepare,rebasePrepared,submit,type PreparedCompaction} from './prepare.js';
import {readLedger} from './kernel/idempotence.js';
import {protectedSource,sessionPins} from './pins.js';
import {readContextSnapshot} from './state/runtime-snapshot.js';
import {pairingForRange} from './kernel/tool-pairing-local.js';
import {prewarmSynthesize,synthesize,releaseSynthesisSession} from './synthesize.js';
import type {SynthesisDiagnostic} from './synthesis-diagnostics.js';
import {formatDiaryNudgeText,type DiaryVerdict} from './diary-verdict.js';

interface HeldFold {
 prepared:PreparedCompaction;
 readonly seqs:readonly number[];
 readonly warmState:string;
 readonly diagnostics:readonly SynthesisDiagnostic[];
 readonly verdict:DiaryVerdict;
}
interface HeldNotice {readonly verdict:DiaryVerdict;readonly operationId:string}

const PERMANENT_HOLD_ERRORS=new Set(['SPAN_SHADOWED','INVALID_SPAN','PROTECTED_RANGE','OPERATION_CONFLICT','NO_GAIN','INVALID_SUMMARY']);

function balanceSegment(s:Session,nodes:readonly number[],chunk:readonly number[]):number[]{
 if(!chunk.length)return [];
 for(let i=0;i<chunk.length;i+=1){
  for(let j=chunk.length;j>i;j-=1){
   const candidate=chunk.slice(i,j);
   const pairing=pairingForRange(s,nodes,candidate);
   if(pairing.fault===undefined&&pairing.before&&pairing.after)return candidate;
   if(pairing.fault===undefined&&!pairing.before)break;
  }
 }
 return [];
}

function splitFoldSegments(s:Session,nodes:readonly number[],rawSeqs:readonly number[]):number[][]{
 const pinned=new Set(sessionPins(s).seqs());
 const latestUser=readContextSnapshot(s).userAdmissionSeq;
 const latestSeq=latestUser.state==='known'?latestUser.value:-1;
 const segments:number[][]=[];
 let chunk:number[]=[];
 const flush=()=>{
  if(!chunk.length)return;
  const balanced=balanceSegment(s,nodes,chunk);
  if(balanced.length)segments.push(balanced);
  chunk=[];
 };
 for(const seq of rawSeqs){
  const ev=s.eventAt(seq);
  const data=ev?.data as Record<string,unknown>|undefined;
  const source=data?.['source'] as Record<string,unknown>|undefined;
  const blocked=seq===latestSeq||pinned.has(seq)||protectedSource(s,seq)!==null||(ev?.type==='user/message'&&(source?.['kind']==='user'||source?.['kind']==='compact-checkpoint'));
  if(blocked){flush();continue;}
  chunk.push(seq);
 }
 flush();
 return segments;
}

interface FoldSegment {readonly mark:StageMark;readonly seqs:readonly number[];readonly tokens:number;readonly atTail:boolean}

export function attachLiveFold(ctx:{on:(event:string,fn:Function)=>unknown},optionsInput:LiveOptions | (()=>LiveOptions),runtime:{sessions:{flush(s:Session):Promise<boolean>};noteRuntime?:NoteRuntime;isModelTidyActive?:(s:Session)=>boolean}){
 const readOptions=typeof optionsInput==='function'?optionsInput:()=>optionsInput;
 const initialOptions=readOptions();
 if(typeof optionsInput!=='function'&&!initialOptions.enabled)return;
 const record=async(sessionId:string,decision:string,reason:string,extra:Record<string,unknown>={})=>{const opts=readOptions();try{await appendFile(opts.logPath,JSON.stringify({at:new Date().toISOString(),engine:'forge-context-v2',phase:'sweep',sessionId,decision,reason,...extra})+'\n','utf8');}catch(error){process.emitWarning(`forge-context-v2: fold log unavailable (${(error as NodeJS.ErrnoException).code??'IO'})`);}};
 const count=(parts:readonly unknown[])=>estimateContentTokens(parts);
 const segmentsOf=(s:Session,mark:StageMark,opts:LiveOptions):FoldSegment[]=>{
  const nodes=s.surface.nodes,start=nodes.indexOf(mark.first),end=nodes.indexOf(mark.last);
  if(start<0||end<start)return [];
  const tailSeq=nodes.at(-1);
  const result:FoldSegment[]=[];
  for(const seqs of splitFoldSegments(s,nodes,nodes.slice(start,end+1))){
   const tokens=seqs.reduce((n,i)=>{const d=s.eventAt(i)!.data as any;return n+count((d.message??d).content??[]);},0);
   if(tokens<opts.minBellyTokens)continue;
   const first=seqs[0]!,last=seqs.at(-1)!;
   const atTail=mark.turn!==null&&last===tailSeq;
   result.push({mark:{turn:mark.turn,first,last},seqs,tokens,atTail});
  }
  return result;
 };
 const states=new WeakMap<Session,StageMarks>(),active=new WeakMap<Session,AbortController>();
 const heldBySession=new WeakMap<Session,Map<string,HeldFold>>();
 const diaryCalls=new WeakMap<Session,Map<string,string>>();
 const lastDiaryWriteSeq=new WeakMap<Session,number>();
 let reviewerSig='';
 let reviewerCache:ReturnType<typeof createStageReviewer>|undefined;
 const getReviewer=(opts:LiveOptions)=>{
  const effective={...opts.stageNote,diary:opts.stageNote.diary!==false&&opts.diaryHold};
  const sig=JSON.stringify(effective);
  if(!reviewerCache||sig!==reviewerSig){
   reviewerSig=sig;
   reviewerCache=createStageReviewer(runtime.noteRuntime,effective,opts.stageNote.route);
  }
  return reviewerCache;
 };
 const stageKeyOf=(mark:StageMark)=>`T1:${mark.turn??'cross'}:${mark.first}:${mark.last}`;
 const requestOf=(s:Session,mark:StageMark,seqs:readonly number[],opts:LiveOptions) => {
  const stageKey=stageKeyOf(mark);
  const reviewer=getReviewer(opts);
  const enrich=opts.stageNote.enabled&&opts.stageNote.route!==undefined&&runtime.noteRuntime!==undefined;
  return {operationId:stageKey,tier:'T1' as const,seqs,count,timeoutMs:opts.stageNote.timeoutMs,
   ...(enrich?{review:(facts:Parameters<typeof reviewer.reviewDetailed>[2],signal?:AbortSignal,transcript?:string)=>reviewer.reviewDetailed(s.id,stageKey,facts,signal,transcript)}:{})};
 };
 const maybePrewarm=(s:Session,mark:StageMark,opts:LiveOptions)=>{
  if(!opts.enabled||opts.mode!=='commit'||runtime.isModelTidyActive?.(s))return;
  for(const seg of segmentsOf(s,mark,opts))prewarmSynthesize(s,requestOf(s,seg.mark,seg.seqs,opts));
 };
 const messageOf=(data:Record<string,any>)=>data.message??data;
 const callIdOf=(message:Record<string,any>|undefined)=>typeof message?.toolCallId==='string'?message.toolCallId:typeof message?.source?.callId==='string'?message.source.callId:undefined;
 // VCP 桥把白名单拒绝、预检拦截与 VCP 侧失败当正常文本返回（**拒绝**/**错误**/**…失败**），不置 isError；
 // dailynote_write 只认 ✓ 开头的成功回执，其余一律视为未写入——Hold 有界，误判方向只是多留一个 idle，不会吞腹地。
 const diaryWriteConfirmed=(message:Record<string,any>|undefined,data:Record<string,any>)=>{
  if(message?.isError===true||data.isError===true||message?.incomplete===true||data.incomplete===true)return false;
  const content=Array.isArray(message?.content)?message.content:[];
  return /^\s*✓/.test(content.filter(block=>block?.type==='text').map(block=>String(block?.text??'')).join(''));
 };
 const observeDiaryWrite=(s:Session,e:SessionEvent)=>{
  const data=(e.data??{}) as Record<string,any>,message=messageOf(data);
  if(e.type==='tool/call'){
   const id=typeof data.callId==='string'?data.callId:callIdOf(message);
   const name=typeof data.name==='string'?data.name:typeof message?.name==='string'?message.name:undefined;
   if(id&&name){let calls=diaryCalls.get(s);if(!calls){calls=new Map();diaryCalls.set(s,calls);}calls.set(id,name);}
   return;
  }
  if(e.type==='assistant/message'){
   const content=Array.isArray(message?.content)?message.content:[];
   let calls=diaryCalls.get(s);if(!calls){calls=new Map();diaryCalls.set(s,calls);}
   for(const block of content)if(block?.type==='tool-call'&&typeof block.id==='string'&&typeof block.name==='string')calls.set(block.id,block.name);
   return;
  }
  if(e.type!=='tool/result')return;
  const id=callIdOf(message),name=id?diaryCalls.get(s)?.get(id):undefined;
  if(id)diaryCalls.get(s)?.delete(id);
  if(name?.toLowerCase()==='dailynote_write'&&diaryWriteConfirmed(message,data))lastDiaryWriteSeq.set(s,e.seq);
 };
 const wroteDiarySince=(s:Session,seq:number)=>{const last=lastDiaryWriteSeq.get(s);return last!==undefined&&last>=seq;};
 const holdEligible=(s:Session,mark:StageMark,opts:LiveOptions)=>opts.diaryHold&&!Boolean((s as any).header?.parentSession)&&!(heldBySession.get(s)?.size)&&!wroteDiarySince(s,mark.first);
 const hasWork=(s:Session|undefined)=>s!==undefined&&((states.get(s)?.queue.length??0)>0||(heldBySession.get(s)?.size??0)>0);
 ctx.on('session/event',(s:Session,e:SessionEvent)=>{const opts=readOptions();observeDiaryWrite(s,e);let state=states.get(s);if(!state){state=new StageMarks();states.set(s,state);}const mark=state.observe(e,opts.completedTurns);if(mark)maybePrewarm(s,mark,opts);});
 ctx.on('session/disposed',(s:Session)=>{active.get(s)?.abort();releaseSynthesisSession(s);states.delete(s);heldBySession.delete(s);diaryCalls.delete(s);lastDiaryWriteSeq.delete(s);reviewerCache?.releaseSession(s.id);});
 async function sweep(s:Session,tail:boolean,signal:AbortSignal):Promise<HeldNotice|undefined>{
  const opts=readOptions();
  if(!opts.enabled)return;
  const marks=states.get(s)?.queue,held=heldBySession.get(s);
  if(active.has(s)||runtime.isModelTidyActive?.(s))return;
  if(tail?(!marks?.length):(!marks?.length&&!held?.size))return;
  const controller=new AbortController();active.set(s,controller);const sig=AbortSignal.any([signal,controller.signal]);
  let notice:HeldNotice|undefined;
  try{
   if(!tail&&held?.size){
    for(const [operationId,item] of [...held]){
     try{
      const ledgerHit=readLedger(s.snapshotEvents()).has(operationId);
      let candidatePrepared=item.prepared;
      if(!ledgerHit){
       const rebased=rebasePrepared(s,item.prepared,count);
       if(rebased===null){
        held.delete(operationId);
        await record(s.id,'defer','SPAN_SHADOWED',{operationId,first:item.seqs[0],last:item.seqs.at(-1),window:'idle-held',warm:item.warmState,diagnostics:item.diagnostics});
        continue;
       }
       if(count(rebased.request.summary)>=rebased.sourceTokens){
        held.delete(operationId);
        await record(s.id,'defer','NO_GAIN',{operationId,first:rebased.request.candidate.sourceSeqs[0],last:rebased.request.candidate.sourceSeqs.at(-1),window:'idle-held',warm:item.warmState,diagnostics:item.diagnostics});
        continue;
       }
       candidatePrepared=rebased;
       item.prepared=rebased;
      }
      const seqs=candidatePrepared.request.candidate.sourceSeqs;
      const result=await submit(s,candidatePrepared,runtime.sessions,sig,{kind:'idle'},{allowTailAppend:true});
      await record(s.id,result.status==='committed'?'commit':'defer',result.status==='committed'?result.status:(result.error?.code??result.status),{operationId,compactionId:result.compactionId,durability:result.durability,first:seqs[0],last:seqs.at(-1),window:'idle-held',warm:item.warmState,diagnostics:item.diagnostics});
      if(result.status==='committed'||(result.error?.code!==undefined&&PERMANENT_HOLD_ERRORS.has(result.error.code)))held.delete(operationId);
      if(result.status==='needs-reconciliation')break;
     }catch(error){
      const code=String((error as {code?:string})?.code??'hold-error').slice(0,80);
      if(PERMANENT_HOLD_ERRORS.has(code))held.delete(operationId);
      await record(s.id,'defer',code,{operationId,first:item.seqs[0],last:item.seqs.at(-1),window:'idle-held'});
     }
    }
    if(held.size===0)heldBySession.delete(s);
   }
   let handled=0;
   if(marks?.length){
    for(const mark of [...marks]){
     if(handled>=opts.maxFoldsPerIdle)break;
     const markIdx=marks.indexOf(mark);
     if(markIdx<0)continue;
     const nodes=s.surface.nodes,start=nodes.indexOf(mark.first),end=nodes.indexOf(mark.last);
     if(start<0||end<start){marks.splice(markIdx,1);continue;}
     if(tail&&(mark.turn===null||end!==nodes.length-1))continue;
     const segments=segmentsOf(s,mark,opts);
     if(!segments.length||opts.mode==='shadow'){marks.splice(markIdx,1);continue;}
     // 原地展开受保护节点切分出的多个子段：
     // - pre-step(tail=true)：仅折叠贴尾段；前置段保留原 turn，留在队列交由 idle 安全折叠。
     // - idle(tail=false)：按 tokens 降序优先落袋大腹地，剩余子段保留在队列中待下次 idle 消化。
     const ordered=tail
      ? [...segments.filter(seg=>seg.atTail),...segments.filter(seg=>!seg.atTail)]
      : [...segments].sort((a,b)=>b.tokens-a.tokens);
     marks.splice(markIdx,1,...ordered.map(seg=>seg.mark));
     for(const seg of ordered){
      if(handled>=opts.maxFoldsPerIdle)break;
      const subMark=seg.mark;
      if(tail&&(!seg.atTail||subMark.turn===null))continue;
      const seqs=seg.seqs,key=stageKeyOf(subMark);
      const request=requestOf(s,subMark,seqs,opts);
      let prepared:PreparedCompaction;
      let diagnostics:SynthesisDiagnostic[]=[];
      let warmState='deterministic';
      let synthDiary:DiaryVerdict|undefined;
      try{
       if(request.review){
        const waitMs=tail?Math.min(opts.stageNote.timeoutMs,15_000):opts.stageNote.timeoutMs;
        const synth=await synthesize(s,{...request,waitMs,...(!tail?{allowTailAppend:true}:{})},sig);
        prepared=synth.prepared;diagnostics=[...synth.diagnostics];synthDiary=synth.diaryVerdict;
        warmState=synth.warm?(synth.enriched?'ready':'warm-fallback'):(synth.enriched?'model':'fallback');
       }else{
        prepared=await prepare(s,{operationId:key,tier:'T1',seqs,count},sig);
       }
      }catch(error){
       const code=String((error as {code?:string})?.code??'prepare-error').slice(0,80);
       if(PERMANENT_HOLD_ERRORS.has(code)){
        const subIdx=marks.indexOf(subMark);if(subIdx>=0)marks.splice(subIdx,1);
        await record(s.id,'defer',code,{operationId:key,first:seqs[0],last:seqs.at(-1),window:tail?'pre-step':'idle'});
        continue;
       }
       throw error;
      }
      if(runtime.isModelTidyActive?.(s))return notice;
      if(tail&&synthDiary?.worthy===true&&holdEligible(s,subMark,opts)){
       const heldMap=heldBySession.get(s)??new Map<string,HeldFold>();
       heldMap.set(key,{prepared,seqs,warmState,diagnostics,verdict:synthDiary});
       heldBySession.set(s,heldMap);
       const subIdx=marks.indexOf(subMark);if(subIdx>=0)marks.splice(subIdx,1);
       handled+=1;
       await record(s.id,'hold','diary-nudge',{operationId:key,first:seqs[0],last:seqs.at(-1),window:'pre-step',warm:warmState,diagnostics});
       notice={verdict:synthDiary,operationId:key};
       continue;
      }
      const writeMode=tail&&subMark.turn!==null?{kind:'current-turn-tail' as const,turn:subMark.turn}:{kind:'idle' as const};
      const result=await submit(s,prepared,runtime.sessions,sig,writeMode,!tail?{allowTailAppend:true}:undefined);
      const fallbackCodes=diagnostics.map(d=>d.code);
      await record(s.id,result.status==='committed'?'commit':'defer',result.status==='committed'?result.status:(result.error?.code??result.status),{operationId:key,compactionId:result.compactionId,durability:result.durability,first:seqs[0],last:seqs.at(-1),window:tail?'pre-step':'idle',warm:warmState,diagnostics,...(fallbackCodes.length?{fallbackCodes}:{})});
      if(result.status!=='committed'){
       if(result.error?.code!==undefined&&PERMANENT_HOLD_ERRORS.has(result.error.code)){
        const subIdx=marks.indexOf(subMark);if(subIdx>=0)marks.splice(subIdx,1);
        continue;
       }
       return notice;
      }
      const subIdx=marks.indexOf(subMark);if(subIdx>=0)marks.splice(subIdx,1);
      handled+=1;
     }
    }
   }
  }catch(error){await record(s.id,'defer',String((error as {code?:string})?.code??'fold-error').slice(0,80));}finally{active.delete(s);}
  return notice;
 }
 ctx.on('agent/pre-step',async({agent,signal}:any,next:()=>unknown)=>{
  let notice:HeldNotice|undefined;
  try{if(agent?.session&&signal)notice=await sweep(agent.session,true,signal);}catch{}
  const d=await next();
  if(notice===undefined||d===null||typeof d!=='object')return d;
  const output=d as Record<string,any>;
  const messages=Array.isArray(output.messages)?output.messages:output.kind==='enter'?[]:undefined;
  if(messages===undefined)return d;
  const verdict=notice.verdict;
  return {...output,messages:[...messages,{id:randomUUID(),role:'user',source:{kind:'forge-context-notice',form:'diary-nudge',tier:'T1',operationId:notice.operationId,diaryKind:verdict.kind},content:[{type:'text',text:formatDiaryNudgeText(verdict,'T1')}]}]};
 });
 const idle=async(agent:any)=>{const s=agent?.session;if(!hasWork(s)||typeof agent?.runMaintenance!=='function')return;await agent.runMaintenance((signal:AbortSignal)=>sweep(s,false,signal));};
 ctx.on('agent/status',({agent,status}:any)=>status==='idle'?idle(agent).catch(()=>undefined):undefined);
 ctx.on('agent/turn-stopping',({agent}:any)=>{const s=agent?.session;const opts=readOptions();if((opts.completedTurns||hasWork(s))&&typeof agent?.whenIdle==='function')void agent.whenIdle().then(()=>idle(agent)).catch(()=>undefined);});
}
