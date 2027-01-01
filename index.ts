import type {Session} from '@deepseek-ai/dsh-session';
import {admitVerdict,type CandidateSpan} from './kernel/admission.js';
import {commitCompaction,type TransactionDeps,type CompactionRequestInput} from './kernel/transaction.js';
import {readLedger} from './kernel/idempotence.js';
export {selectSpan,listCandidates,issuedCandidate,resolveCompactParams} from './candidates.js';
import {assertUnpinned} from './pins.js';
export {assertUnpinned,protectedSource} from './pins.js';
import {surfaceHashOf} from './state/snapshot.js';
import {ForgeContextError} from './kernel/errors.js';
import type {Stage} from './stages.js';
export * from './history/blocks.js';
export * from './history/read.js';
export * from './history/search.js';
export * from './pressure.js';
export * from './evidence.js';
export { buildT1Transcript, buildT2Transcript, assistantFallbackNote } from './transcript.js';
export {estimateGain,describeGainShortfall,MIN_GAIN_RATIO,MIN_GAIN_TOKENS} from './gain.js';
import {estimateGain,describeGainShortfall} from './gain.js';
import {estimateContentTokens} from './content-tokens.js';
import {issuedCandidate} from './candidates.js';
export {computeProtection,spansProtected,isSupersededMemo,isSupersededStageMemo} from './state/protection.js';
export {readContextSnapshot,describeField,forgeExtension} from './state/runtime-snapshot.js';
export {known,absent,unavailable,surfaceHashOf} from './state/snapshot.js';
import {createHash} from 'node:crypto';

import {prepare,rebasePrepared,submit} from './prepare.js';
export {prepare,rebasePrepared,rebaseRetiredSeqs,submit,type PrepareOptions,type PreparedCompaction,type SubmitOptions} from './prepare.js';
import {readT2DraftOptions,type T2DraftOptions} from './t2-draft.js';
import type {NoteRuntime} from './sidecar-note.js';
import {
 prewarmSynthesize,synthesize,cancelSynthesize,takeSynthesize,peekSynthesize,
 type SynthesizeRequest,type SynthesizeResult,type SynthesisDiagnostic,
} from './synthesize.js';
export {
 synthesize,prewarmSynthesize,takeSynthesize,peekSynthesize,cancelSynthesize,releaseSynthesisSession,
 synthesisDiagnostics,failedDiagnostics,Synthesizer,sharedSynthesizer,
 type SynthesizeRequest,type SynthesizeResult,type SynthesisHandle,
} from './synthesize.js';
export * from './diary-verdict.js';
type HostParams=CandidateSpan & {operationId:string;hint?:string;summary:unknown;autoDraft:boolean};
import {computeProtection as currentProtection} from './state/protection.js';
import {readContextSnapshot as currentContext} from './state/runtime-snapshot.js';
function assertToolRange(session:Session,seqs:readonly number[]){
 assertUnpinned(session,seqs);const protectedSeqs=currentProtection(session,currentContext(session)).seqs;
 const hit=seqs.find(seq=>protectedSeqs.has(seq));if(hit!==undefined)throw new ForgeContextError('PROTECTED_RANGE',`当前保护范围包含 #${hit}`,{nextAction:'refresh-candidates'});
}
const hostCount=(blocks:readonly unknown[])=>estimateContentTokens(blocks);
function formatAuthoredSummary(summary:unknown):string|undefined{
  if(typeof summary==='string'){const t=summary.trim();return t||undefined;}
  if(summary===null||typeof summary!=='object'||Array.isArray(summary))return undefined;
  const r=summary as Record<string,unknown>;
  const sections:string[]=[];
  const main=typeof r['summary']==='string'?r['summary'].trim():'';
  if(main)sections.push(main);
  if(Array.isArray(r['requirements'])&&r['requirements'].length){
    const reqs=r['requirements'].map((x:any)=>typeof x?.text==='string'?`- [${x.origin||'user'}] ${x.text.trim()}`:'').filter(Boolean);
    if(reqs.length)sections.push('保留约束：\n'+reqs.join('\n'));
  }
  if(Array.isArray(r['decisions'])&&r['decisions'].length){
    const decs=r['decisions'].map((d:unknown)=>typeof d==='string'?`- ${d.trim()}`:'').filter(Boolean);
    if(decs.length)sections.push('决策：\n'+decs.join('\n'));
  }
  if(Array.isArray(r['openIssues'])&&r['openIssues'].length){
    const issues=r['openIssues'].map((o:unknown)=>typeof o==='string'?`- ${o.trim()}`:'').filter(Boolean);
    if(issues.length)sections.push('未决项：\n'+issues.join('\n'));
  }
  if(typeof r['nextAction']==='string'&&r['nextAction'].trim()){
    sections.push(`下一步：${r['nextAction'].trim()}`);
  }
  const superseded=readSupersededOpenIssues(summary);
  if(sections.length===0&&superseded.length){
    sections.push(`已核销历史未决项（${superseded.length}）：${superseded.join('、')}`);
  }
  const text=sections.join('\n').trim();
  return text||undefined;
}
function readSupersededOpenIssues(summary:unknown):readonly string[]{
  if(!summary||typeof summary!=='object'||Array.isArray(summary))return [];
  const raw=(summary as Record<string,unknown>)['supersededOpenIssues'];
  if(!Array.isArray(raw))return [];
  return raw.filter((v):v is string=>typeof v==='string'&&v.trim()!=='').map(v=>v.trim());
}
async function prepareHostDraft(session:Session,p:HostParams,signal?:AbortSignal){
 const issued=issuedCandidate(session,p.candidateId);
 if(p.snapshotId!==issued.snapshotId||JSON.stringify(p.sourceSeqs)!==JSON.stringify(issued.sourceSeqs))throw new ForgeContextError('STALE_SNAPSHOT','候选与签发不符',{nextAction:'refresh-candidates'});
 assertToolRange(session,issued.sourceSeqs);
 const authoredNote=p.autoDraft?undefined:formatAuthoredSummary(p.summary);
 if(!p.autoDraft&&!authoredNote)throw new ForgeContextError('INVALID_SUMMARY','手写摘要内容不能为空',{nextAction:'revise-summary'});
 const supersededOpenIssues=readSupersededOpenIssues(p.summary);

 const prepared=await prepare(session,{operationId:p.operationId,tier:'T2',seqs:issued.sourceSeqs,count:hostCount,...(authoredNote?{authoredNote}:{}),...(supersededOpenIssues.length?{supersededOpenIssues}:{})},signal);
 const gain=estimateGain(prepared.sourceTokens,prepared.request.summaryText);
 return {prepared,gain};
}
export async function previewCompaction(_deps:unknown,session:Session,p:HostParams,signal?:AbortSignal){
 const {prepared,gain}=await prepareHostDraft(session,p,signal);
 const stage=prepared.request.metadata!.v2 as Stage;
 const seqs=stage.facts.items.filter(i=>i.kind==='user'&&p.sourceSeqs.includes(i.seq)).map(i=>i.seq);
 const beforeCount=session.surface.nodes.length,retainedCount=beforeCount-p.sourceSeqs.length;
 return {mode:'preview',writes:0,commitReady:gain.passes,snapshotId:p.snapshotId,sourceSeqs:p.sourceSeqs,gain,
  spanUserMessages:{seqs,substantiveUserSeqs:seqs,note:'真实用户原话由宿主保留'},gate:{ok:gain.passes,code:gain.passes?'passed':'NO_GAIN',summaryChars:prepared.request.summaryText.length,summaryTextTokens:gain.summaryTokens},
  surface:{beforeCount,afterCount:retainedCount+1,retainedCount,replacementAt:session.surface.nodes.indexOf(p.sourceSeqs[0]!)},quality:{factCount:stage.facts.items.length},evidenceRefs:[],protection:[],note:gain.passes?'零写预览；尚未提交':describeGainShortfall(gain)};
}

type HostDeps=TransactionDeps & {idleMaintenance?:boolean;noGain?:import('./no-gain.js').NoGainMemory;noteRuntime?:NoteRuntime;t2Options?:T2DraftOptions};
const T2_WARM_GRACE_MS=45_000;
const hostWarmOptions=new WeakMap<Session,Map<string,T2DraftOptions>>();
function rememberWarmOptions(session:Session,operationId:string,options:T2DraftOptions):void{
 let map=hostWarmOptions.get(session);
 if(!map){map=new Map();hostWarmOptions.set(session,map);}
 map.set(operationId,options);
 if(map.size>32){const oldest=map.keys().next().value;if(oldest!==undefined)map.delete(oldest);}
}
function hostSynthesis(session:Session,deps:Pick<HostDeps,'noteRuntime'|'t2Options'>,p:HostParams,allowTailAppend=false):SynthesizeRequest|undefined{
 if(!p.autoDraft||!deps.noteRuntime)return;
 if(deps.t2Options)rememberWarmOptions(session,p.operationId,deps.t2Options);
 const options=deps.t2Options??hostWarmOptions.get(session)?.get(p.operationId)??readT2DraftOptions();
 const supersededOpenIssues=readSupersededOpenIssues(p.summary);
 if(options.enabled)return {operationId:p.operationId,hint:p.hint,tier:'T2',seqs:p.sourceSeqs,count:hostCount,model:{runtime:deps.noteRuntime,options},timeoutMs:options.timeoutMs,...(allowTailAppend?{allowTailAppend:true}:{}),...(supersededOpenIssues.length?{supersededOpenIssues}:{})};
}
export function prewarmHostCandidate(session:Session,p:HostParams,deps:Pick<HostDeps,'noteRuntime'|'t2Options'>,signal?:AbortSignal){
 const request=hostSynthesis(session,deps,p,true);return request?prewarmSynthesize(session,request,signal):undefined;
}
/** Read-only inspection of a settled T2 prewarm; safe after a tail append. */
export function peekHostCandidate(session:Session,p:HostParams,deps:Pick<HostDeps,'noteRuntime'|'t2Options'>):SynthesizeResult|undefined{
 const request=hostSynthesis(session,deps,p,true);return request?peekSynthesize(session,{...request,allowTailAppend:true}):undefined;
}
export async function compactWithSummary(deps:HostDeps,session:Session,p:HostParams,signal?:AbortSignal){
 const hostMode=p.autoDraft?'auto':'authored';
 const superseded=readSupersededOpenIssues(p.summary);
 const hostDraftHash=p.autoDraft?(superseded.length?createHash('sha256').update(JSON.stringify({supersededOpenIssues:superseded})).digest('hex'):undefined):createHash('sha256').update(JSON.stringify(p.summary)).digest('hex');
 const previous=readLedger(session.snapshotEvents()).get(p.operationId)?.[0];
 let request:CompactionRequestInput,gain:ReturnType<typeof estimateGain>,diagnostics:SynthesisDiagnostic[]=[];
 if(previous){
   const meta=previous.metadata,original=meta?.hostCandidate as CandidateSpan|undefined;
   if(!original||meta?.hostMode!==hostMode||meta?.hostDraftHash!==hostDraftHash||original.candidateId!==p.candidateId||original.snapshotId!==p.snapshotId||JSON.stringify(original.sourceSeqs)!==JSON.stringify(p.sourceSeqs))throw new ForgeContextError('OPERATION_CONFLICT','该操作编号已用于不同请求',{nextAction:'report-to-user'});
   const summaryEv=session.eventAt(previous.summarySeq);
   if(!summaryEv)throw new ForgeContextError('NEEDS_RECONCILIATION','历史压缩摘要事件缺失，请重新核对日志',{nextAction:'re-observe-log'});
   const event=summaryEv.data as CompactionRequestInput;
   const text=(event.summary[0] as {text:string}).text;
   request={operationId:p.operationId,candidate:meta.candidate as CandidateSpan,summary:event.summary,summaryText:text,provider:event.provider,model:event.model,maxTokens:event.maxTokens,usage:event.usage};gain=meta.gain as typeof gain;
  }else{
   const preparingSurface=surfaceHashOf(session);
   const synthRequest=hostSynthesis(session,deps,p,deps.idleMaintenance===true);
   const reused=deps.idleMaintenance&&synthRequest?peekSynthesize(session,{...synthRequest,allowTailAppend:true}):undefined;
   if(reused){
    gain=reused.gain;request=reused.prepared.request;diagnostics=[...reused.diagnostics];
   }else{
    const warm=synthRequest?prewarmSynthesize(session,synthRequest,signal):undefined;
    let draft:Awaited<ReturnType<typeof prepareHostDraft>>;
    try{draft=await prepareHostDraft(session,p,signal);}
    catch(error){if(warm)cancelSynthesize(session,warm.key);throw error;}
    gain=draft.gain;request=draft.prepared.request;
    if(synthRequest){
      const waitMs=Math.min(synthRequest.timeoutMs??T2_WARM_GRACE_MS, T2_WARM_GRACE_MS);
      const synthesized=await synthesize(session,{...synthRequest,waitMs},signal);
      diagnostics=[...synthesized.diagnostics];
      if(synthesized.enriched){gain=synthesized.gain;request=synthesized.prepared.request;}
    }
   }
   const liveSurface=surfaceHashOf(session);
   if(liveSurface!==preparingSurface){
    if(deps.idleMaintenance===true){
      const rebased=rebasePrepared(session,{sessionId:session.id,request,sourceTokens:gain.spanTokens},hostCount);
      if(rebased!==null&&admitVerdict(session,{...rebased.request.candidate,snapshotId:liveSurface}).ok){
        request={...rebased.request,candidate:{...rebased.request.candidate,snapshotId:liveSurface}};
        gain=estimateGain(rebased.sourceTokens,request.summaryText);
      }else{
        throw new ForgeContextError('STALE_SNAPSHOT','草稿生成期间会话表面已变化',{nextAction:'refresh-candidates'});
      }
    }else{
      throw new ForgeContextError('STALE_SNAPSHOT','草稿生成期间会话表面已变化',{nextAction:'refresh-candidates'});
    }
   }
   if(!gain.passes){deps.noGain?.remember(session.id,p.candidateId);throw new ForgeContextError('NO_GAIN',describeGainShortfall(gain),{nextAction:'narrow-range'});}
   request={...request,metadata:{...request.metadata,hostCandidate:{candidateId:p.candidateId,snapshotId:p.snapshotId,sourceSeqs:p.sourceSeqs},hostMode,hostDraftHash,gain}};
   assertToolRange(session,request.candidate.sourceSeqs);
  }
  const receipt=deps.idleMaintenance
   ?await submit(session,{sessionId:session.id,request,sourceTokens:gain.spanTokens},deps.sessions,signal,{kind:'idle'},{allowTailAppend:true})
   :await commitCompaction(deps,session,request,signal);
 if(receipt.status==='committed')deps.noGain?.forget(session.id,p.candidateId);
 const entry=receipt.status==='committed'?readCompressionReceipt(session,p.operationId):null;
 return {receipt,gain,summaryBlock:entry?{blockId:`sb:${entry.summarySeq}`}:null,completedByHost:['facts'],quality:{mode:'structured'},diagnostics};
}
export async function compactBatchWithSummaries(deps:HostDeps,session:Session,requests:readonly HostParams[],signal?:AbortSignal,afterCommit?:(result:Awaited<ReturnType<typeof compactWithSummary>>)=>Promise<boolean>){
 const initial=surfaceHashOf(session), prior=readLedger(session.snapshotEvents()),validItems:number[]=[], rejected:{index:number;operationId:string;code:string;message:string}[]=[];
 const used=new Set<number>(), ids=new Set<string>();
 for(const [index,p] of requests.entries()){
   signal?.throwIfAborted();
   try{
     if(ids.has(p.operationId)||p.sourceSeqs.some(s=>used.has(s)))throw new ForgeContextError('OPERATION_CONFLICT','批次内操作编号或源区间重复',{nextAction:'narrow-range'});
     if(!prior.has(p.operationId)){const v=await previewCompaction(deps,session,p,signal);if(!v.commitReady)throw new ForgeContextError('NO_GAIN',v.note,{nextAction:'narrow-range'});}
     validItems.push(index);ids.add(p.operationId);for(const s of p.sourceSeqs)used.add(s);
   }catch(e){const err=e as Error&{code?:string};rejected.push({index,operationId:p.operationId,code:err.code??'BATCH_FAILED',message:err.message});}
 }
 if(!validItems.length)throw new ForgeContextError('INVALID_SUMMARY','批次无可提交项，未写入',{nextAction:'revise-summary',detail:{rejected,validItems}});
 let expected=initial, stoppedReason:string|null=null,failure:{index:number;code:string;message:string}|null=null;
 const results=new Map<number,Awaited<ReturnType<typeof compactWithSummary>>>();
 const positions=new Map(session.surface.nodes.map((seq,i)=>[seq,i]));
 const order=[...validItems].sort((a,b)=>(positions.get(requests[b]!.sourceSeqs[0]!)??-1)-(positions.get(requests[a]!.sourceSeqs[0]!)??-1));
 for(const i of order){const p=requests[i]!;try{
   signal?.throwIfAborted();if(surfaceHashOf(session)!==expected)throw new ForgeContextError('STALE_SNAPSHOT','批次间表面已变化',{nextAction:'refresh-candidates'});
   const before=[...session.surface.nodes];const outcome=await compactWithSummary(deps,session,p,signal);results.set(i,outcome);
   if(outcome.receipt.status!=='committed'||outcome.receipt.durability!=='confirmed'){stoppedReason='回执未确认';break;}
   const now=session.surface.nodes;const start=before.indexOf(p.sourceSeqs[0]!);
   const intended=prior.has(p.operationId)?before:[...before.slice(0,start),now[start],...before.slice(start+p.sourceSeqs.length)];
   if(now.length!==intended.length||now.some((s,j)=>s!==intended[j])){stoppedReason='提交期间表面另有变化';break;}
   expected=surfaceHashOf(session);if(afterCommit&&!await afterCommit(outcome)){stoppedReason='宿主复测已达目标或维护状态变化';break;}
 }catch(e){const err=e as Error&{code?:string};failure={index:i,code:signal?.aborted?'CANCELLED':err.code??'BATCH_FAILED',message:err.message};stoppedReason='批次已停止；已确认项保留';break;}}
 const outcomes=validItems.filter(i=>results.has(i)).map(i=>results.get(i)!);
 return {outcomes,requested:requests.length,processed:outcomes.length,rejected,validItems,rejectedItems:rejected.map(r=>r.index),partial:!!rejected.length,remainingOperationIds:requests.filter((_,i)=>!results.has(i)).map(p=>p.operationId),stoppedReason,failure};
}
export function compactOutcomeView(outcome:Awaited<ReturnType<typeof compactWithSummary>>){
 const {shadowedSeqs,...receipt}=outcome.receipt;
 return {receipt:{...receipt,...(shadowedSeqs?{shadowedCount:shadowedSeqs.length}:{})},gain:outcome.gain,summaryBlockId:outcome.summaryBlock?.blockId??null,quality:outcome.quality,completedByHost:outcome.completedByHost,diagnostics:outcome.diagnostics};
}
export function readCompressionReceipt(session:Session,operationId:string){
  const entry=readLedger(session.snapshotEvents()).get(operationId)?.[0];
  if(!entry)throw new ForgeContextError('INVALID_SPAN','未找到此 operationId 的压缩账本',{nextAction:'re-observe-log'});
  return entry;
}
export * from './flow-guard.js';
export * from './auto-tidy.js';
export * from './panel-service.js';
export * from './exchange-cleanup.js';
export {attachLiveFold} from './live-fold.js';
export {StageMarks} from './stage-marks.js';
export {resolveLiveFoldOptions,readCachedConfigFile} from './live-options.js';
export {createStageReviewer} from './stage-review.js';
export {StageNoteService,parseStageNoteOutput} from './sidecar-note.js';
export {estimateContentTokens,IMAGE_TOKEN_ESTIMATE} from './content-tokens.js';
export {RouteBreaker,sharedRouteBreaker,DEFAULT_BREAKER_THRESHOLD,DEFAULT_BREAKER_COOLDOWN_MS} from './route-breaker.js';
export type {RouteIdentity,RouteBreakerState} from './route-breaker.js';
export {readT2DraftOptions,draftWithModel,draftWithModelDetailed} from './t2-draft.js';
export {consumeBoundedText,consumeBoundedStageStream,type BoundedTextStreamOptions,type BoundedTextStreamResult,type BoundedStageStreamOptions,type BoundedStageStreamResult} from './bounded-stream.js';
export {makeDiagnostic,diagnosticOf,reasonDiagnostic} from './synthesis-diagnostics.js';
export type {SynthesisDiagnostic,SynthesisDiagnosticCode,SynthesisRoute} from './synthesis-diagnostics.js';
export {writeRegionDirectly} from './kernel/direct-region-write.js';
export {buildRehydrateBlock,collectRehydrateFacts,REHYDRATE_MAX_CHARS,REHYDRATE_MAX_FILES} from './post-compact-rehydrate.js';



