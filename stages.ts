import type {Fact,SpanFacts,FileOrigin} from './facts.js';
import type {DiaryVerdict} from './diary-verdict.js';

export type Review = {note?:string; resolved?:readonly {failedSeq:number;greenSeq:number}[]; diaryVerdict?:DiaryVerdict};
type DeadEnd = {seq:number;by:number;summary:string};
export type StageConstraint = {seq:number;text:string};
export type Stage = {tier:'T1'|'T2';facts:SpanFacts;notes:string[];retired:{seq:number;by:number}[];sourceSeqs?:number[];fallbackNote?:string;diaryVerdict?:DiaryVerdict;probed?:string[];deadEnds?:DeadEnd[];constraints?:StageConstraint[]};
type FileFact = Extract<Fact,{kind:'file'}>;
type TaskFact = Extract<Fact,{kind:'task'}>;
type ShellFact = Extract<Fact,{kind:'shell'}>;
type IssueFact = Extract<Fact,{kind:'issue'}>;
type UserFact = Extract<Fact,{kind:'user'}>;
const isFile=(f:Fact):f is FileFact=>f.kind==='file';
const isTask=(f:Fact):f is TaskFact=>f.kind==='task';
const isShell=(f:Fact):f is ShellFact=>f.kind==='shell';
const isIssue=(f:Fact):f is IssueFact=>f.kind==='issue';
const isUser=(f:Fact):f is UserFact=>f.kind==='user';
const ORDER:Record<Fact['kind'],number>={user:0,reply:1,file:2,task:3,shell:4,probe:5,issue:6};
const identity=(f:Fact)=>`${f.kind}:${f.seq}`;
const seqOrder=(a:Fact,b:Fact)=>a.seq-b.seq||ORDER[a.kind]-ORDER[b.kind];
const oneLine=(value:string,limit:number)=>{const text=value.replace(/\s+/g,' ').trim();return text.length<=limit?text:`${text.slice(0,limit-1)}…`;};
const fileKey=(project:string,path:string)=>`${project}\u0000${path}`;

function latestByKey<T extends Fact>(facts:readonly T[],key:(f:T)=>string):T[]{
  const map=new Map<string,T>();
  for(const f of [...facts].sort(seqOrder))map.set(key(f),f);
  return [...map.values()].sort(seqOrder);
}

interface FileEntity{
  readonly project:string;
  readonly originPath:string;
  path:string;
  readonly origin:FileOrigin;
  exists:boolean;
  moved:boolean;
  last:FileFact;
}

/**
 * File lifecycle reduces to a state, not a list of historical actions.
 *
 * origin=created + RemoveFile -> net zero (a temporary scaffold disappears).
 * origin=existing + RemoveFile -> RemoveFile(original path), because moving
 * A->B and later deleting B still means the original A is gone.
 * MoveFile carries the source through path changes, so an A->B->C chain emits
 * one MoveFile(A->C) instead of three unrelated path rows.
 */
function reduceFileFacts(ops:readonly FileFact[]):FileFact[]{
  const entities=new Map<string,FileEntity>();
  const edit=(f:FileFact):void=>{
    const key=fileKey(f.project,f.path);
    const current=entities.get(key);
    if(current===undefined){
      entities.set(key,{project:f.project,originPath:f.path,path:f.path,origin:f.origin??'existing',exists:true,moved:false,last:f});
      return;
    }
    current.exists=true;current.last=f;
  };
  for(const f of [...ops].sort((a,b)=>a.seq-b.seq)){
    if(f.path==='')continue;
    if(f.action==='CreateFile'){
      entities.set(fileKey(f.project,f.path),{project:f.project,originPath:f.path,path:f.path,origin:'created',exists:true,moved:false,last:f});
      continue;
    }
    if(f.action==='RemoveFile'){
      const key=fileKey(f.project,f.path),current=entities.get(key);
      if(current===undefined){
        entities.set(key,{project:f.project,originPath:f.path,path:f.path,origin:'existing',exists:false,moved:false,last:f});
      }else if(current.origin==='created'){
        entities.delete(key);
      }else{
        current.exists=false;current.last=f;
      }
      continue;
    }
    if(f.action==='MoveFile'){
      const from=f.from??f.path,to=f.to??f.path;
      if(from===''||to===''||from===to){edit(f);continue;}
      const current=entities.get(fileKey(f.project,from));
      const source=current??{project:f.project,originPath:from,path:from,origin:f.origin??'existing',exists:true,moved:false,last:f};
      entities.delete(fileKey(f.project,to));
      entities.delete(fileKey(f.project,from));
      source.path=to;source.exists=true;source.moved=true;source.last=f;
      entities.set(fileKey(f.project,to),source);
      continue;
    }
    edit(f);
  }
  const out:FileFact[]=[];
  for(const entity of entities.values()){
    if(!entity.exists){
      if(entity.origin==='created')continue;
      out.push({kind:'file',seq:entity.last.seq,project:entity.project,path:entity.originPath,action:'RemoveFile',
        node:entity.last.node??'',batch:entity.last.batch??'',origin:'existing'});
      continue;
    }
    if(entity.origin==='created'){
      out.push({kind:'file',seq:entity.last.seq,project:entity.project,path:entity.path,action:'CreateFile',
        node:entity.last.node??'',batch:entity.last.batch??'',origin:'created'});
      continue;
    }
    if(entity.moved){
      out.push({kind:'file',seq:entity.last.seq,project:entity.project,path:entity.path,action:'MoveFile',
        node:entity.last.node??'',batch:entity.last.batch??'',origin:'existing',from:entity.originPath,to:entity.path});
      continue;
    }
    out.push({kind:'file',seq:entity.last.seq,project:entity.project,path:entity.path,action:entity.last.action||'EditCode',
      node:entity.last.node??'',batch:entity.last.batch??'',origin:'existing'});
  }
  return out.sort(seqOrder);
}

/** Review opinions still require a later green and a later landed closure in the same T1 span. */
function reviewRetirements(facts:SpanFacts,review:Review):Stage['retired']{
  const items=[...facts.items].sort(seqOrder);
  const closures=new Map<number,number>(),greens=new Set<number>(),failed=new Set<number>();
  let nextClosure=-1;
  for(let i=items.length-1;i>=0;i--){
    const f=items[i]!;
    if(f.kind==='issue'){closures.set(f.seq,nextClosure);failed.add(f.seq);}
    if(f.kind==='shell'&&f.exit===0)greens.add(f.seq);
    if(f.kind==='task'&&(f.action==='complete'||f.action==='advance'))nextClosure=f.callSeq??-1;
  }
  const out:Stage['retired']=[];
  const seen=new Set<number>();
  for(const r of review.resolved??[]){
    if(!Number.isSafeInteger(r.failedSeq)||!Number.isSafeInteger(r.greenSeq)||r.failedSeq<1||r.greenSeq<1)continue;
    if(seen.has(r.failedSeq)||!failed.has(r.failedSeq)||failed.has(r.greenSeq)||!greens.has(r.greenSeq))continue;
    if(r.failedSeq>=r.greenSeq)continue;
    const closure=closures.get(r.failedSeq)??-1;
    if(r.greenSeq>=closure)continue;
    seen.add(r.failedSeq);out.push({seq:r.failedSeq,by:r.greenSeq});
  }
  return out;
}

const isVerification=(command:string)=>/test|build|check|pytest|tsc|lint|selftest|verify/i.test(command);

function dedupePending(groups:readonly SpanFacts[]):{callSeq:number;invocationKey:string}[]{
  const map=new Map<string,{callSeq:number;invocationKey:string}>();
  for(const group of groups)for(const p of group.pendingShells??[]){
    map.set(`${p.callSeq}\u0000${p.invocationKey}`,{callSeq:p.callSeq,invocationKey:p.invocationKey});
  }
  return [...map.values()].sort((a,b)=>a.callSeq-b.callSeq||a.invocationKey.localeCompare(b.invocationKey));
}

function reduce(tier:Stage['tier'],groups:readonly SpanFacts[],notes:readonly string[],retiredInput:readonly {seq:number;by:number}[],fallbackNote?:string,diaryVerdict?:DiaryVerdict,priorProbed:readonly string[]=[],priorDeadEnds:readonly DeadEnd[]=[]):Stage{
  const sourceSet=new Set<number>();
  const raw:Fact[]=[];
  for(const group of groups){
    for(const seq of group.sourceSeqs??[])if(Number.isSafeInteger(seq)&&seq>0)sourceSet.add(seq);
    for(const item of group.items){raw.push(item);if(Number.isSafeInteger(item.seq)&&item.seq>0)sourceSet.add(item.seq);}
  }
  const seen=new Set<string>();
  const all=raw.filter(item=>{const key=identity(item);if(seen.has(key))return false;seen.add(key);return true;}).sort(seqOrder);
  const pending=dedupePending(groups);
  const fileOps=all.filter((f):f is FileFact=>isFile(f)&&f.path!=='');
  const opaqueFiles=latestByKey(all.filter((f):f is FileFact=>isFile(f)&&f.path===''),f=>`opaque:${f.action||'?'}`);
  const users=all.filter(isUser);
  const tasks=latestByKey(all.filter(isTask),f=>f.task!==''?`task:${f.project}\u0000${f.task}`:`task-seq:${f.seq}`);
  const shells=all.filter(isShell);
  const issues=all.filter(isIssue);
  const retired=new Map<number,number>();
  for(const r of retiredInput)if(Number.isSafeInteger(r.seq)&&Number.isSafeInteger(r.by)&&r.seq>0&&r.by>r.seq&&!retired.has(r.seq))retired.set(r.seq,r.by);

  const shellsByKey=new Map<string,ShellFact[]>();
  for(const shell of shells){
    if(shell.invocationKey===undefined)continue;
    const list=shellsByKey.get(shell.invocationKey)??[];
    list.push(shell);shellsByKey.set(shell.invocationKey,list);
  }
  for(const list of shellsByKey.values())list.sort((a,b)=>a.seq-b.seq);

  // Exact rerun: a later outcome for the SAME invocation supersedes every earlier
  // failed attempt. A pending invocation after the failure blocks the claim
  // because the host has not observed the final state yet.
  for(const shell of shells){
    if(shell.exit===0||shell.invocationKey===undefined)continue;
    const list=shellsByKey.get(shell.invocationKey)??[];
    const last=list.filter(s=>s.seq>shell.seq).at(-1);
    if(last===undefined||last.exit!==0)continue;
    if(last.callSeq===undefined||last.callSeq<=shell.seq||last.seq<=last.callSeq)continue;
    if(pending.some(p=>p.invocationKey===shell.invocationKey&&p.callSeq>shell.seq))continue;
    if(!retired.has(shell.seq))retired.set(shell.seq,last.seq);
  }
  // Some issue facts survive without their shell row (for example a prior T1
  // card). The stored invocation key is enough to apply the same exact proof.
  for(const issue of issues){
    if(retired.has(issue.seq)||issue.invocationKey===undefined)continue;
    const list=shellsByKey.get(issue.invocationKey)??[];
    const last=list.filter(s=>s.seq>issue.seq).at(-1);
    if(last===undefined||last.exit!==0)continue;
    if(last.callSeq===undefined||last.callSeq<=issue.seq||last.seq<=last.callSeq)continue;
    if(pending.some(p=>p.invocationKey===issue.invocationKey&&p.callSeq>issue.seq))continue;
    if(!retired.has(issue.seq))retired.set(issue.seq,last.seq);
  }

  const closures=tasks.filter(t=>t.action==='complete'||t.action==='advance').sort(seqOrder);
  // A landed closure for the SAME project/task retires the task-action issue it
  // closed. Project identity is part of the proof: completion in another project
  // with the same display task number cannot retire this one.
  for(const issue of issues){
    if(retired.has(issue.seq)||issue.tool!=='project_forge'||issue.project===''||issue.task==='')continue;
    const close=closures.find(c=>c.seq>issue.seq&&c.project===issue.project&&c.task===issue.task);
    if(close!==undefined)retired.set(issue.seq,close.seq);
  }
  // A later committed write to the same (project,path) proves the edit path is
  // no longer failed. An unrelated path, even in the same stage, never retires it.
  for(const issue of issues){
    if(retired.has(issue.seq)||(issue.tool!=='forge_edit'&&issue.tool!=='project_forge')||issue.path===undefined)continue;
    const hit=fileOps.find(f=>f.seq>issue.seq&&(issue.project===''||f.project===''||f.project===issue.project)
      &&[f.path,f.from,f.to].some(path=>path===issue.path));
    if(hit!==undefined)retired.set(issue.seq,hit.seq);
  }

  const unresolved=issues.filter(issue=>!retired.has(issue.seq));
  const failedShells=shells.filter(shell=>shell.exit!==0&&!retired.has(shell.seq));
  const failedKeys=new Set(failedShells.flatMap(shell=>shell.invocationKey===undefined?[]:[shell.invocationKey]));
  const lineage=shells.filter(shell=>shell.invocationKey!==undefined&&failedKeys.has(shell.invocationKey));
  const green=shells.filter(shell=>shell.exit===0);
  const verified=green.filter(shell=>isVerification(shell.command));
  const terminal=[...verified.slice(-2),...green.slice(-2)];
  const keptShells=new Map<number,ShellFact>();
  for(const shell of [...lineage,...terminal])keptShells.set(shell.seq,shell);
  const netFiles=reduceFileFacts(fileOps);
  const items=[...users,...tasks,...netFiles,...opaqueFiles,...keptShells.values(),...unresolved].sort(seqOrder);
  const facts:{items:Fact[];pendingShells?:{callSeq:number;invocationKey:string}[];sourceSeqs?:number[]}={
    items,
    ...(pending.length===0?{}:{pendingShells:pending}),
    ...(sourceSet.size===0?{}:{sourceSeqs:[...sourceSet].sort((a,b)=>a-b)}),
  };
  const cleanNotes=[...new Set(notes.filter(note=>typeof note==='string').map(note=>note.trim()).filter(note=>note!==''))];
  const cleanFallback=typeof fallbackNote==='string'&&fallbackNote.trim()!==''?fallbackNote.trim():undefined;
  const retiredRows=[...retired].sort((a,b)=>a[0]-b[0]).map(([seq,by])=>({seq,by}));
  const probed=[...new Set([...priorProbed,...raw.flatMap(f=>f.kind==='probe'&&f.target.trim()!==''?[oneLine(f.target.trim(),80)]:[])])].slice(0,6);
  const deadBySeq=new Map(priorDeadEnds.map(d=>[d.seq,d] as const));
  const issuesBySeq=new Map(issues.filter(f=>f.reason.trim()!=='').map(f=>[f.seq,f] as const));
  const failedBySeq=new Map(shells.filter(f=>f.exit!==0&&f.output.trim()!=='').map(f=>[f.seq,f] as const));
  for(const {seq,by} of retiredRows){
    const issue=issuesBySeq.get(seq),shell=failedBySeq.get(seq);
    if(issue!==undefined||shell!==undefined){
      const detail=issue?.reason??shell?.output??'';
      deadBySeq.set(seq,{seq,by,summary:`#${seq}→#${by} ${issue?.tool??'shell'}: ${oneLine(detail,80)}`});
    }
  }
  const deadEnds=[...deadBySeq.values()].sort((a,b)=>a.seq-b.seq).slice(-6);
  return {tier,facts,notes:cleanNotes,retired:retiredRows,...(sourceSet.size===0?{}:{sourceSeqs:[...sourceSet].sort((a,b)=>a-b)}),...(cleanFallback===undefined?{}:{fallbackNote:cleanFallback}),...(diaryVerdict===undefined?{}:{diaryVerdict}),...(probed.length?{probed}:{}),...(deadEnds.length?{deadEnds}:{})};
}

function dedupeConstraints(items:readonly {seq:number;text:string}[]):StageConstraint[] {
  const seen=new Set<string>(),out:StageConstraint[]=[];
  for(const item of items){
    if(!Number.isSafeInteger(item?.seq)||typeof item?.text!=='string')continue;
    const text=item.text.trim();if(text==='')continue;
    const key=`${item.seq}\u0000${text}`;
    if(seen.has(key))continue;seen.add(key);out.push({seq:item.seq,text});
  }
  return out.sort((a,b)=>a.seq-b.seq);
}
function withConstraints(stage:Stage,items:readonly {seq:number;text:string}[]):Stage {
  const merged=dedupeConstraints([...items,...stage.facts.items.filter(isUser).map(user=>({seq:user.seq,text:user.text}))]);
  return merged.length>0?{...stage,constraints:merged}:stage;
}
export function stageT1(facts:SpanFacts,review:Review={},fallbackNote?:string):Stage {
  const note=review.note?.trim();
  const stage=reduce('T1',[facts],note?[note]:[],reviewRetirements(facts,review),fallbackNote,review.diaryVerdict);
  return withConstraints(stage,[...(facts.constraints??[])]);
}

function matchSupersededIssues(groups:readonly SpanFacts[],superseded?:readonly string[]):{seq:number;by:number}[]{
  if(!superseded||superseded.length===0)return [];
  const wanted=superseded.map(s=>typeof s==='string'?s.trim():'').filter(Boolean);
  if(wanted.length===0)return [];
  const wantedSeqs=new Set<number>();
  const wantedTexts=new Set<string>();
  for(const entry of wanted){
    const m=/^#?(\d+)(?:\b.*)?$/.exec(entry);
    if(m&&(entry.startsWith('#')||/^\d+$/.test(entry))){
      const seq=Number(m[1]);
      if(Number.isSafeInteger(seq)&&seq>0)wantedSeqs.add(seq);
    }
    wantedTexts.add(entry);
    wantedTexts.add(oneLine(entry,160));
  }
  let maxSeq=0;
  const issues:IssueFact[]=[];
  for(const g of groups){
    for(const s of g.sourceSeqs??[])if(Number.isSafeInteger(s)&&s>maxSeq)maxSeq=s;
    for(const item of g.items){
      if(Number.isSafeInteger(item.seq)&&item.seq>maxSeq)maxSeq=item.seq;
      if(item.kind==='issue')issues.push(item);
    }
  }
  const out:{seq:number;by:number}[]=[];
  for(const issue of issues){
    const rendered=renderIssue(issue);
    const reasonLine=oneLine(issue.reason,160);
    if(wantedSeqs.has(issue.seq)||wantedTexts.has(issue.reason.trim())||wantedTexts.has(reasonLine)||wantedTexts.has(rendered)){
      out.push({seq:issue.seq,by:Math.max(maxSeq,issue.seq+1)});
    }
  }
  return out;
}

/** Inputs in surface order. Use metadata, never the rendered text, even when compacting T2 again. */
export function stageT2(stages:readonly Stage[],supersededOpenIssues?:readonly string[]):Stage {
  const groups=stages.map(stage=>({...stage.facts,...(stage.sourceSeqs===undefined?{}:{sourceSeqs:[...stage.sourceSeqs]})}));
  const fallback=stages.map(s=>s.fallbackNote?.trim()??'').filter(Boolean);
  const uniqueFallback=[...new Set(fallback)].slice(-2).join(' ｜ ');
  const retired=[...stages.flatMap(stage=>stage.retired),...matchSupersededIssues(groups,supersededOpenIssues)];
  const stage=reduce('T2',groups,stages.flatMap(stage=>stage.notes),retired,uniqueFallback?oneLine(uniqueFallback,500):undefined,
    undefined,stages.flatMap(s=>s.probed??[]),stages.flatMap(s=>s.deadEnds??[]));
  return withConstraints(stage,stages.flatMap(s=>[...(s.constraints??[])]));
}

function renderFile(f:FileFact):string{
  const anchor=f.node!==''||f.batch!==''?` [${[f.node,f.batch].filter(Boolean).join('/')}]`:'';
  if(f.action==='CreateFile')return `创建 ${f.path}${anchor}`;
  if(f.action==='RemoveFile')return `删除 ${f.path}${anchor}`;
  if(f.action==='MoveFile')return `移动 ${f.from??'?'}→${f.path}${anchor}`;
  if(f.action==='EditCode')return `修改 ${f.path}${anchor}`;
  return `${f.action||'写入'} ${f.path}${anchor}`;
}
function renderTask(f:TaskFact):string{return `@${f.project||'?'} task=${f.task||'?'} ${f.action}`;}
function renderShell(f:ShellFact):string{return `#${f.seq} Exit=${f.exit??'?'} ${oneLine(f.command,80)}${f.output===''?'':` | ${oneLine(f.output,200)}`}`;}
function renderIssue(f:IssueFact):string{return `#${f.seq} ${f.tool}: ${oneLine(f.reason,160)}`;}

export function render(stage:Stage):string {
  const items=stage.facts.items;
  const users=items.filter(isUser);
  const files=items.filter(isFile);
  const tasks=items.filter(isTask);
  const shells=items.filter(isShell);
  const issues=items.filter(isIssue);
  const greens=shells.filter(shell=>shell.exit===0);
  const seqs=(stage.sourceSeqs?.length?stage.sourceSeqs:items.map(item=>item.seq)).filter(seq=>Number.isSafeInteger(seq));
  const span=seqs.length===0?'#?–#?':`#${Math.min(...seqs)}–#${Math.max(...seqs)}`;
  const route=[`${files.length} 文件`,`${tasks.length} 任务`,`${stage.retired.length} 折返`];
  if(issues.length>0)route.push(`${issues.length} 未决`);
  const constraints=stage.constraints?.length?stage.constraints:users.map(user=>({seq:user.seq,text:user.text}));
  const rows=['【物理终态印章】',`📌 原指令（逐字，${constraints.length}）`];
  if(constraints.length===0)rows.push('- 无真实用户指令');
  else for(const user of constraints){
    const text=user.text.trim();
    if(text.length<=360) rows.push(`- #${user.seq} ${text}`);
    else {
      const directives=new Set<string>();
      for(const [match] of text.slice(180,-100).matchAll(/(?:不要|禁止|严禁|切勿|不得|必须|务必|只允许|仅限|只改|别动|never|must\s+not|do\s+not)[^。！？!?\r\n;；]{1,80}/gi)){
        directives.add(oneLine(match,80));
        if(directives.size===2)break;
      }
      const middle=directives.size?`，中段约束：${[...directives].join('；')}`:'';
      rows.push(`- #${user.seq} ${oneLine(text.slice(0,180),180)} …（全文 ${text.length} 字${middle}，调 forge_context read {seq:${user.seq}} 查看）… ${oneLine(text.slice(-100),100)}`);
    }
  }
  rows.push(`✅ 文件净动作（${files.length}）：${files.length===0?'无':files.map(renderFile).join(' ｜ ')}`);
  if(files.length===0&&stage.probed?.length)rows.push(`🔍 已勘探（${stage.probed.length}）：${stage.probed.join(' ｜ ')}`);
  if(tasks.length>0)rows.push(`✅ 任务终态：${tasks.map(renderTask).join(' ｜ ')}`);
  if(greens.length>0)rows.push(`✅ 末次门禁：${greens.slice(-2).map(renderShell).join(' ｜ ')}`);
  if(issues.length>0)rows.push(`⚠️ 真·未决（${issues.length}）：${issues.map(renderIssue).join(' ｜ ')}`);
  const notes=[...new Set(stage.notes.map(note=>note.trim()).filter(note=>note!==''))];
  const why=notes.length>0?notes.join('\n\n'):undefined;
  if(stage.deadEnds?.length)rows.push(`⚡ 已排雷（${stage.deadEnds.length}）：${stage.deadEnds.map(d=>d.summary).join(' ｜ ')}`);
  rows.push('【归档路标】',`[归档 ${span} · ${route.join(' / ')} · 查细节调 forge_context read/search]`);
  const fallback=why===undefined?stage.fallbackNote?.trim():undefined;
  rows.push('【Why 卡】',...(why!==undefined?[why]:fallback?[fallback]:['（未生成模型笔记；上半层物理终态已可直接接手。）']));
  return rows.join('\n');
}
