import {createHash} from 'node:crypto';
import {StageNoteService,type NoteRoute,type StageNoteOptions,type NoteRuntime,type PendingFailureInput,type GreenShellRef} from './sidecar-note.js';
import type {SpanFacts} from './facts.js';
import type {Review} from './stages.js';
import type {DiaryVerdict} from './diary-verdict.js';
import {reasonDiagnostic,type SynthesisDiagnostic} from './synthesis-diagnostics.js';

export interface StageReviewOutcome {
  readonly review: Review;
  readonly diagnostic?: SynthesisDiagnostic;
  readonly diaryVerdict?: DiaryVerdict;
}

export function createStageReviewer(runtime:NoteRuntime|undefined,options:StageNoteOptions,route?:NoteRoute){
 const service=new StageNoteService(runtime,options);
 return {
  releaseSession:(id:string)=>service.releaseSession(id),
  async reviewDetailed(sessionId:string,stageKey:string,facts:SpanFacts,signal?:AbortSignal,transcriptOverride?:string):Promise<StageReviewOutcome>{
   const pendingFailures:PendingFailureInput[]=[],greenShellSeqs:GreenShellRef[]=[],dialogue:string[]=[],ledger:string[]=[];
   const issues=new Set(facts.items.filter(f=>f.kind==='issue').map(f=>f.seq));
   for(const f of facts.items){
    if(f.kind==='user'||f.kind==='reply'){dialogue.push(`#${f.seq} ${f.kind}: ${f.text}`);continue;}
    ledger.push(JSON.stringify(f));
    if(f.kind!=='shell')continue;
    if(f.exit===0&&!issues.has(f.seq))greenShellSeqs.push({seq:f.seq,command:f.command});
    else if(f.callSeq!==undefined)pendingFailures.push({seq:f.seq,callSeq:f.callSeq,verdict:f.exit===null?'unknown':'failed',exitCode:f.exit,command:f.command,diagnostic:f.output});
   }
   const override=transcriptOverride?.trim()??'';
   const inherited=(facts.constraints??[]).filter(c=>!override.includes(c.text.trim().slice(0,40)))
    .map(c=>`#${c.seq} user: ${c.text}`).join('\n');
   const evidence=override!==''?override:dialogue.join('\n');
   const transcript=[inherited,evidence].filter(Boolean).join('\n');
   const text=ledger.join('\n');
   const sourceHash=createHash('sha256').update(JSON.stringify([text,transcript,pendingFailures,greenShellSeqs])).digest('hex');
   const result=await service.summarize({sessionId,stageKey,sourceHash,route,ledger:text,transcript,pendingFailures,greenShellSeqs},signal);
   signal?.throwIfAborted();
   if(result.kind==='model')return {review:{note:result.text,resolved:result.resolvedCandidates?.map(r=>({failedSeq:r.failedSeq,greenSeq:r.resolvedBySeq}))},...(result.diaryVerdict===undefined?{}:{diaryVerdict:result.diaryVerdict})};
   // A disabled note is an explicit configuration, not a failure worth logging
   // on every stage. Once enabled, every fallback keeps its safe reason.
   if(!options.enabled)return {review:{}};
   return {review:{},diagnostic:reasonDiagnostic(result.reason,'review',route,{
     ...(result.diagnostic?.code===undefined?{}:{code:result.diagnostic.code}),
     ...(result.diagnostic?.status===undefined?{}:{status:result.diagnostic.status}),
   })};
  },
  async review(sessionId:string,stageKey:string,facts:SpanFacts,signal?:AbortSignal):Promise<Review>{
   return (await this.reviewDetailed(sessionId,stageKey,facts,signal)).review;
  },
 };
}
