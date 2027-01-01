import type {Session} from '@deepseek-ai/dsh-session';
import {admitVerdict,firstShadowableIndex,type CandidateSpan} from './kernel/admission.js';
import {pairingForRange} from './kernel/tool-pairing-local.js';
import {surfaceHashOf} from './state/snapshot.js';
import {sessionPins} from './pins.js';
import {computeProtection} from './state/protection.js';
import {readContextSnapshot} from './state/runtime-snapshot.js';
import {createHash} from 'node:crypto';
import {estimateContentTokens} from './content-tokens.js';
import {isRealUserEvent,isSubstantiveText} from './history/users.js';
import {ForgeContextError} from './kernel/errors.js';
import {readLedger} from './kernel/idempotence.js';
const issued=new WeakMap<Session,Map<string,CandidateSpan>>();
export function candidateIdentity(tier:'T1'|'T2',seqs:readonly number[]){return `${tier}:${createHash('sha256').update(JSON.stringify(seqs)).digest('hex')}`;}
export function issuedCandidate(session:Session,id:string){
  const found=issued.get(session)?.get(id);
  if(!found)throw new ForgeContextError('STALE_SNAPSHOT','候选未在该会话签发，请重新列出',{nextAction:'refresh-candidates'});
  return {...found,sourceSeqs:[...found.sourceSeqs]};
}
function hasSummaryPayload(summary:unknown):boolean{
  if(typeof summary==='string')return summary.trim().length>0;
  if(summary===null||typeof summary!=='object'||Array.isArray(summary))return false;
  const record=summary as Record<string,unknown>;
  if(typeof record['summary']==='string'&&record['summary'].trim().length>0)return true;
  return Object.keys(record).some(k=>{
    if(k==='summary'||k==='supersededOpenIssues'||k==='supersededRequirements')return false;
    const v=record[k];
    return Array.isArray(v)?v.length>0:v!==undefined&&v!==null&&String(v).trim()!=='';
  });
}
export function resolveCompactParams(session:Session,input:{operationId:string;candidateId:string;snapshotId?:string;sourceSeqs?:readonly number[];summary?:unknown;autoDraft?:boolean;hint?:string}){
  const meta=readLedger(session.snapshotEvents()).get(input.operationId)?.[0]?.metadata;
  const recorded=(meta?.hostCandidate??meta?.candidate) as CandidateSpan|undefined;
  const candidate=recorded??issuedCandidate(session,input.candidateId);
  if(candidate.candidateId!==input.candidateId || (input.snapshotId!==undefined&&input.snapshotId!==candidate.snapshotId) || (input.sourceSeqs?.length&&JSON.stringify(input.sourceSeqs)!==JSON.stringify(candidate.sourceSeqs)))throw new ForgeContextError('STALE_SNAPSHOT','候选身份或序列与签发不一致',{nextAction:'refresh-candidates'});
  const autoDraft=input.autoDraft!==undefined?input.autoDraft===true:!hasSummaryPayload(input.summary);
  return {...candidate,sourceSeqs:[...candidate.sourceSeqs],operationId:input.operationId,hint:input.hint,summary:input.summary,autoDraft};
}
/**
 * Try progressively shorter contiguous subsegments, longest first, so trimming
 * unbalanced edges cannot discard an otherwise committable middle.
 * The attempt budget is fixed: pairing is linear per probe, so the worst case
 * stays bounded instead of degenerating into an unbounded O(N^2) search.
 */
function balanceCandidateSpan(session:Session,surfaceNodes:readonly number[],span:readonly number[]):number[]{
  const length=span.length;
  if(length<2)return [];
  const maxAttempts=512;
  let attempts=0;
  for(let removed=1;removed<length&&attempts<maxAttempts;removed++){
    for(let left=0;left<=removed&&attempts<maxAttempts;left++){
      const right=length-(removed-left);
      if(right-left<1)continue;
      const candidate=span.slice(left,right);
      attempts+=1;
      const pairing=pairingForRange(session,surfaceNodes,candidate);
      if(pairing.fault!==undefined||!pairing.before||!pairing.after||pairing.openInsideRange!==0)continue;
      const admitted=admitVerdict(session,{
        candidateId:candidateIdentity('T2',candidate),
        snapshotId:surfaceHashOf(session),
        sourceSeqs:candidate,
      });
      if(admitted.ok)return candidate;
    }
  }
  return [];
}

export function listCandidates(session:Session,limit?:number){
  const snapshotId=surfaceHashOf(session),pinnedSeqs=sessionPins(session).seqs(),protectedSeqs=computeProtection(session,readContextSnapshot(session),{pinnedSeqs}).seqs;
  const candidates:(CandidateSpan & {submittable:true;tier:'T2'})[]=[];let span:number[]=[];
  const end=()=>{if(!span.length)return;const sourceSeqs=span;span=[];
    const candidate={candidateId:candidateIdentity('T2',sourceSeqs),snapshotId,sourceSeqs};
    if(admitVerdict(session,candidate).ok){candidates.push({...candidate,tier:'T2',submittable:true});return;}
    const balanced=balanceCandidateSpan(session,nodes,sourceSeqs);
    if(!balanced.length)return;
    const trimmed={candidateId:candidateIdentity('T2',balanced),snapshotId,sourceSeqs:balanced};
    if(admitVerdict(session,trimmed).ok)candidates.push({...trimmed,tier:'T2',submittable:true});};
  const nodes=session.surface.nodes.slice(firstShadowableIndex(session));
  for(const seq of nodes){if(protectedSeqs.has(seq))end();else span.push(seq);}end();
  const ranked=candidates.map(c=>{let estimatedTokens=0,prunableTokens=0,containsPriorSummary=false;for(const seq of c.sourceSeqs){const e=session.eventAt(seq)!,data=e.data as any;containsPriorSummary ||= e.type==='user/message'&&data.source?.kind==='compact-checkpoint';const msg=data.message??data;const tokens=estimateContentTokens(msg.content??[]);estimatedTokens+=tokens;if(e.type==='tool/result')prunableTokens+=tokens;}return {...c,estimatedTokens,prunableTokens,containsPriorSummary};}).sort((a,b)=>(b.estimatedTokens+b.prunableTokens)-(a.estimatedTokens+a.prunableTokens));
  const visible=ranked.slice(0,Math.min(128,Math.max(0,limit??128))).map(c=>{
    const userMessages=c.sourceSeqs.flatMap(seq=>{const e=session.eventAt(seq)!;if(!isRealUserEvent(e))return [];const blocks=(e.data as any).content??[];
      const body=blocks.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n');return [{seq,text:body.slice(0,1200),truncated:body.length>1200,substantive:isSubstantiveText(body)||blocks.some((b:any)=>b.type!=='text')}];});
    const substantiveUserSeqs=userMessages.filter(m=>m.substantive).map(m=>m.seq);
    return {...c,userMessages,substantiveUserSeqs,truncatedUserSeqs:userMessages.filter(m=>m.truncated).map(m=>m.seq),autoDraftEligible:substantiveUserSeqs.length===0};
  });
  const cache=issued.get(session)??new Map<string,CandidateSpan>();
  for(const c of visible){cache.delete(c.candidateId);cache.set(c.candidateId,{candidateId:c.candidateId,snapshotId:c.snapshotId,sourceSeqs:[...c.sourceSeqs]});}
  while(cache.size>128)cache.delete(cache.keys().next().value!);
  issued.set(session,cache);return {snapshotId,pinnedSeqs,candidates:visible};
}
export function selectSpan(session:Session,tier:'T1'|'T2'):number[]{
  const nodes=session.surface.nodes;
  let first=0,lastUser=-1,firstCall=-1,lastResult=-1;
  for(let i=0;i<nodes.length;i++){
    const event=session.eventAt(nodes[i]!)!,data=event.data as Record<string,any>;
    if(event.type==='system/message'){first=i+1;lastUser=firstCall=lastResult=-1;continue;}
    if(event.type==='user/message'&&data.source?.kind==='user'){lastUser=i;firstCall=lastResult=-1;continue;}
    if(event.type==='assistant/message'&&firstCall<0&&data.message?.content?.some((b:any)=>b.type==='tool-call'))firstCall=i;
    if(event.type==='tool/result'&&firstCall>=0)lastResult=i;
  }
  if(tier==='T2')return lastUser>first?nodes.slice(first,lastUser):[];
  return firstCall>=first&&lastResult>firstCall?nodes.slice(firstCall,lastResult+1):[];
}
