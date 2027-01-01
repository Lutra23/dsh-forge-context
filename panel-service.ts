import type {Session} from '@deepseek-ai/dsh-session';
import {AutoTidy} from './auto-tidy.js';
import type {Field} from './state/snapshot.js';
import type {PressureReading} from './pressure.js';
import {listCandidates} from './candidates.js';
import {computeProtection,type ProtectionReason} from './state/protection.js';
import {readOpenObjectives} from './state/open-objectives.js';
import {buildStageIndex} from './state/task-stages.js';
import {readContextSnapshot,describeField} from './state/runtime-snapshot.js';
import {capacityVerdict} from './flow-guard.js';
import {workBudget} from './pressure.js';
import {changePin,sessionPins} from './pins.js';
import {NoGainMemory} from './no-gain.js';
import {randomUUID} from 'node:crypto';
import {buildBlockIndex} from './history/blocks.js';
import {readPage,readAll,type ReadCursor} from './history/read.js';
import {searchSession} from './history/search.js';
import {readUserMessages,type UserMessageOptions} from './history/users.js';

type SummaryRequest={requestId:string;sessionId:string;createdAt:string;deliveredAt:string|null};
export class ForgeContextPanelService {
  private readonly tidies=new Map<string,AutoTidy>();
  private readonly readings=new WeakMap<Session,Field<PressureReading>>();
  private readonly requests=new Map<string,SummaryRequest>();
  automaticOf(id:string){let state=this.tidies.get(id);if(!state){state=new AutoTidy();this.tidies.set(id,state);}return state;}
  setPressure(session:Session,reading:Field<PressureReading>,observe=true){this.readings.set(session,reading);if(observe)this.automaticOf(session.id).observe(reading);}
  private readonly sessions=new Map<string,WeakRef<Session>>();
  private readonly noGains=new Map<string,NoGainMemory>();
  pinnedSeqsOf(id:string){const live=this.sessions.get(id)?.deref();return live?sessionPins(live).seqs():[];}
  noGainOf(id:string){let memory=this.noGains.get(id);if(!memory){memory=new NoGainMemory();this.noGains.set(id,memory);}return memory;}
  releaseSession(sessionId:string):void{
    const tidy=this.tidies.get(sessionId);
    if(tidy){tidy.dispose();this.tidies.delete(sessionId);}
    this.sessions.delete(sessionId);
    const noGain=this.noGains.get(sessionId);
    if(noGain){noGain.releaseSession(sessionId);this.noGains.delete(sessionId);}
    for(const [requestId,request] of this.requests)if(request.sessionId===sessionId)this.requests.delete(requestId);
  }
  handle(session:Session){
    this.sessions.set(session.id,new WeakRef(session));
    const index=()=>buildBlockIndex(session);
    return {
      sessionId:session.id,
      candidates:(limit?:number)=>{
        const result=listCandidates(session,limit),memory=this.noGainOf(session.id);
        const sorted=result.candidates.map(c=>memory.recalls(session.id,c.candidateId)?{...c,previouslyNoGain:true as const}:c);
        sorted.sort((a,b)=>(('previouslyNoGain' in a)?1:0)-(('previouslyNoGain' in b)?1:0));
        return {...result,candidates:sorted};
      },
      status:()=>{const pressure=this.readings.get(session)??{state:'unavailable' as const,reason:'尚无宿主计量'};
        const snap=readContextSnapshot(session),stage=buildStageIndex(snap),stageCounts={current:0,finished:0,upcoming:0,halted:0};for(const item of stage.items)stageCounts[item.stage]++;
        const {snapshotId,pinnedSeqs,candidates}=listCandidates(session),counts=new Map<ProtectionReason,number>();
        for(const {reasons} of computeProtection(session,snap,{pinnedSeqs}).entries)for(const reason of reasons)counts.set(reason,(counts.get(reason)??0)+1);
        const protectionCounts=[...counts].map(([reason,count])=>({reason,count})).sort((a,b)=>b.count-a.count);
        return {sessionId:session.id,snapshotId,pinnedSeqs,protectionCounts,openObjectives:readOpenObjectives(session,snap),logTailSeq:snap.logTailSeq,replaceGeneration:snap.replaceGeneration,bound:snap.bound,focus:describeField(snap.forge,f=>f.taskId===null?`${f.projectId} (project-bound, no task)`:`#${f.taskId} ${f.title}`),stageCounts,collapsibleTaskIds:stage.items.filter(i=>i.collapsible&&i.id!==null).map(i=>i.id),haltedTaskIds:stage.halted.filter(i=>i.id!==null).map(i=>i.id),pinned:sessionPins(session).list().map(({seq,purpose})=>({seq,purpose})),safeCandidateCount:candidates.length,pressure,verdict:capacityVerdict(pressure),workBudget:pressure.state==='known'?workBudget(pressure.value):null,automatic:this.automaticOf(session.id).view()};},
      pin:(seq:number,purpose:string,revision?:number)=>changePin(session,seq,purpose,revision),
      unpin:(seq:number,revision?:number)=>changePin(session,seq,null,revision),
      blocks:()=>{const ix=index();return {snapshotId:ix.logVersion.surfaceHash,blocks:ix.blocks.map(({blockId,seq,kind,chars,onSurface,shadowedBy})=>({blockId,seq,kind,chars,onSurface,shadowedBy}))};},
      search:(query:string,limit?:number,options:{offset?:number;seqs?:readonly number[];onSurface?:boolean}={})=>searchSession(index(),query,{...options,...(limit===undefined?{}:{limit})}),
      read:(blockId:string,cursor?:ReadCursor|null,maxTokens?:number)=>readPage(index(),{...(cursor?{cursor}:{blockId}),...(maxTokens===undefined?{}:{maxTokens})}),
      readBlockFull:(blockId:string)=>readAll(index(),blockId),
      userMessages:(options:UserMessageOptions={})=>readUserMessages(session,options),
      forceUnlock:(reason:string)=>this.automaticOf(session.id).forceUnlock(reason),
    };
  }
  pendingSummaries(id:string){return [...this.requests.values()].filter(r=>r.sessionId===id);}
  requestSummary(sessionId:string){const pending=this.pendingSummaries(sessionId)[0];if(pending)return pending;
    const request:SummaryRequest={requestId:`sr-${randomUUID()}`,sessionId,createdAt:new Date().toISOString(),deliveredAt:null};
    this.requests.set(request.requestId,request);return request;
  }
  deliverSummary(id:string){const r=this.requests.get(id);if(!r)return null;this.requests.delete(id);r.deliveredAt=new Date().toISOString();return r;}
  cancelSummary(id:string,sessionId:string){return this.requests.get(id)?.sessionId===sessionId&&this.requests.delete(id);}
}
export const createPanelService=()=>new ForgeContextPanelService();
let shared:ForgeContextPanelService|undefined;
export const getSharedPanelService=()=>shared??=createPanelService();
