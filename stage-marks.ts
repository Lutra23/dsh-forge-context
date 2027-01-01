import type {SessionEvent} from '@deepseek-ai/dsh-session';
import {isSubstantiveText} from './history/users.js';
import {tailReceipt,receiptLanded} from './receipt.js';

const MAX_STAGE_MARKS = 64;
export interface StageMark {turn:number|null;first:number;last:number}
export class StageMarks {
 private turn:number|null=null;
 private stageTurn:number|null=null;
 private first:number|null=null;
 private last:number|null=null;
 private priorSegments:StageMark[]=[];
 private mirror=new Map<string,string>();
 private regularTodos=new Map<string,string>();
 private closures=new Map<string,'forge'|'todo'>();
 private pending=new Set<string>();
 private closed=false;
 readonly queue:StageMark[]=[];
 private resetCurrent():void{
  this.first=this.last=this.stageTurn=null;
  this.closures.clear();this.pending.clear();this.closed=false;
 }
 private resetStage():void{
  this.resetCurrent();
  this.priorSegments.length=0;
 }
 private stashCurrentToPrior():void{
  if(this.first!==null&&this.last!==null&&this.first<=this.last){
   this.priorSegments.push({turn:null,first:this.first,last:this.last});
   if(this.priorSegments.length>MAX_STAGE_MARKS)this.priorSegments.splice(0,this.priorSegments.length-MAX_STAGE_MARKS);
  }
  this.resetCurrent();
 }
 private hasActiveTask():boolean{
  for(const status of this.mirror.values())if(status==='doing'||status==='in_progress')return true;
  for(const status of this.regularTodos.values())if(status==='in_progress')return true;
  return false;
 }
 private mark(turnOverride?:number|null):StageMark|undefined{
  const markTurn=turnOverride!==undefined?turnOverride:(this.turn!==null&&this.stageTurn===this.turn?this.turn:null);
  const current=this.first!==null&&this.last!==null&&this.first<=this.last?{turn:markTurn,first:this.first,last:this.last}:undefined;
  const emitted=[...this.priorSegments,...(current?[current]:[])];
  for(const item of emitted)this.queue.push(item);
  if(this.queue.length>MAX_STAGE_MARKS)this.queue.splice(0,this.queue.length-MAX_STAGE_MARKS);
  this.resetStage();
  return emitted.at(-1);
 }
 observe(event:SessionEvent,completedTurns:boolean):StageMark|undefined{
  const data=event.data as Record<string,any>;
  if(event.type==='todo/write'&&data.forge===true){
   const next=new Map<string,string>(),project=data.forgeMirror?.projectId;let completed=false;
   if(typeof project==='string'&&project&&Array.isArray(data.forgeTasks))for(const t of data.forgeTasks){
    if(!t||!['string','number'].includes(typeof t.id)||typeof t.status!=='string')continue;
    const key=JSON.stringify([project,String(t.id)]),prior=this.mirror.get(key);next.set(key,t.status);
    if((prior==='doing'||prior==='in_progress')&&(t.status==='done'||t.status==='completed'))completed=true;
   }
   this.mirror=next;
   if(completed&&(this.first!==null||this.priorSegments.length>0)&&!this.closures.size){
    if(this.pending.size===0&&(this.last!==null||this.priorSegments.length>0))return this.mark();
    this.closed=true;
   }
   return undefined;
  }
  if(event.type==='todo/write'&&data.forge!==true&&Array.isArray(data.todos)){
   const next=new Map<string,string>();let completed=false;
   for(const t of data.todos){
    if(!t||typeof t.content!=='string'||typeof t.status!=='string')continue;
    const prior=this.regularTodos.get(t.content);next.set(t.content,t.status);
    if((prior==='in_progress'||prior==='pending')&&t.status==='completed')completed=true;
   }
   this.regularTodos=next;
   if(completed&&(this.first!==null||this.priorSegments.length>0)&&!this.closures.size){
    if(this.pending.size===0&&(this.last!==null||this.priorSegments.length>0))return this.mark();
    this.closed=true;
   }
   return undefined;
  }
  if(event.type==='turn/start'){this.turn=typeof data.turn==='number'?data.turn:null;return undefined;}
  if(event.type==='step/start'){this.pending.clear();return undefined;}
  if(event.type==='turn/end'){
   const ok=completedTurns&&data.reason?.kind==='completed';
   const mark=ok?this.mark(null):undefined;
   this.turn=null;this.closures.clear();this.pending.clear();
   if(ok){
    this.resetStage();
   }else if(data.reason?.kind==='aborted'||data.reason?.kind==='error'){
    if(this.hasActiveTask())this.stashCurrentToPrior();
    else this.resetStage();
   }
   return mark;
  }
  if(event.type==='user/message'){
   const kind=data.source?.kind;
   if(kind==='compact-checkpoint'){
    const op=(event as {surfaceOp?:unknown}).surfaceOp as {op?:unknown;startSeq?:unknown;endSeq?:unknown}|undefined;
    if(op&&typeof op==='object'&&op.op==='replace'&&typeof op.startSeq==='number'&&typeof op.endSeq==='number'&&op.startSeq<=op.endSeq){
     const startSeq=op.startSeq,endSeq=op.endSeq;
     this.priorSegments=this.priorSegments.filter(seg=>seg.last<startSeq||seg.first>endSeq);
     if(this.first!==null){
      const curEnd=this.last??this.first;
      if(!(endSeq<this.first||startSeq>curEnd))this.resetCurrent();
     }
    }else{
     this.resetStage();
    }
    return undefined;
   }
   if(kind==='user'){
    const blocks=Array.isArray(data.content)?data.content:[];
    const text=blocks.filter((b:any)=>b?.type==='text'&&typeof b.text==='string').map((b:any)=>b.text).join('\n');
    const substantive=isSubstantiveText(text)||blocks.some((b:any)=>b?.type!=='text');
    if(substantive&&!this.hasActiveTask()){
     this.resetStage();
    }else{
     this.stashCurrentToPrior();
    }
   }
   return undefined;
  }
  if(this.turn===null||data.turn!==undefined&&data.turn!==this.turn)return undefined;
  const m=data.message??data;
  if(event.type==='assistant/message'){
   for(const c of m.content??[]){if(c.type!=='tool-call')continue;if(this.first===null){this.first=event.seq;this.stageTurn=this.turn;}if(typeof c.id==='string'&&c.id)this.pending.add(c.id);let a=c.arguments;
    if(typeof a==='string'){try{a=JSON.parse(a);}catch{continue;}}
    if(c.name==='project_forge'&&a?.command==='TaskAction'&&(a.taskAction==='complete'||a.taskAction==='advance'))this.closures.set(c.id,'forge');
    if(c.name==='todo_checkpoint'&&a?.complete===true&&a?.action!=='reset')this.closures.set(c.id,'todo');
   }return undefined;
  }
  if(event.type!=='tool/result'||this.first===null)return undefined;
  this.last=event.seq;const id=m.toolCallId??m.source?.callId,kind=this.closures.get(id);this.closures.delete(id);
  if(typeof id==='string')this.pending.delete(id);
  if(kind&&!m.isError&&!data.isError&&!m.incomplete&&!data.incomplete){
   const text=(m.content??[]).filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n');
   if(kind==='todo'||receiptLanded(tailReceipt(text)?.status??''))this.closed=true;
  }
  return this.closed&&this.pending.size===0?this.mark():undefined;
 }
}
