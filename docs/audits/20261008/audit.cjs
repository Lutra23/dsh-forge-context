'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const base = 'D:/DSH/DSH Desktop/resources/app/node_modules/@deepseek-ai/';
const profileDir = 'C:/Users/szou5/.dsh/profiles/desktop';
const forgeDir = 'C:/Users/szou5/Desktop/code/work/dsh-project-forge';
const report = {generatedAt:new Date().toISOString(), syntheticOnly:true, modelRequests:0, cases:[]};
const seam = n => import(pathToFileURL(base+n+'/lib/index.js'));
async function run(name, fn) {
  try { report.cases.push({name, ...await fn()}); }
  catch(e) { report.cases.push({name, probeError:e.stack}); }
}
(async()=>{
 const boot = await seam('dsh-app-boot');
 const {Context} = await seam('cordis');
 const {ModuleLoader} = await seam('cordis-plugin-loader');
 const {Session,SessionStore} = await seam('dsh-session');
 const {SessionProjectionRegistry} = await seam('dsh-session-projection');
 const {TokenMeter} = await seam('dsh-token-meter');
 const llm = await seam('dsh-llm');
 const {defineTool} = await seam('dsh-tools');
 const root = new Context();
 const profile = boot.loadProfileDirectory('dsh',profileDir,base+'dsh/package.json');
 new boot.PluginPackages(root,{resolution:await boot.createRuntimeResolution({installAnchor:base+'dsh/package.json',profile})});
 const loader = ModuleLoader.fromInternal(), parent = pathToFileURL(profileDir+'/').href;
 const mod = await loader.import('@dsh-external/dsh-forge-context',parent,{});
 const host = await loader.import(pathToFileURL(forgeDir+'/lib/host-tools.cjs').href,parent,{});
 const ctx = new Context();
 await ctx.plugin(SessionStore); await ctx.plugin(SessionProjectionRegistry); await ctx.plugin(TokenMeter); await ctx.plugin(mod.default);
 await new Promise(r=>setTimeout(r,0));
 ctx.on('session/flush',()=>{}); // mock persistence participation; never installs production file storage
 const addAssistant = (s,text) => s.append('assistant/message',{turn:1,step:1,message:{...llm.createAssistantMessage({content:[{type:'text',text}]}),source:{kind:'model',provider:'audit',model:'synthetic'}},stream:[],usage:{inputTokens:1,outputTokens:1,totalTokens:2,cacheReadTokens:0}},{surfaceOp:'append'});
 function fixture(id) {
  const s=ctx.sessions.create('context-audit-'+id,{meta:{cwd:__dirname,agentPreset:'forge'}});
  s.append('turn/start',{turn:1});s.append('step/start',{turn:1,step:1});
  s.append('system/message',{turn:1,step:1,message:llm.createSystemMessage('Synthetic audit system')},{surfaceOp:'append'});
  s.append('user/message',llm.createUserMessage({content:[{type:'text',text:'Audit request: preserve the agreed constraints.'}],source:{kind:'user'}}),{surfaceOp:'append'});
  for(let i=0;i<18;i++)addAssistant(s,`Block ${i}: `+'Synthetic historical evidence. '.repeat(100));
  return s;
 }
 const params = (c,id,summary='Synthetic prior investigation summary.') => ({operationId:id,candidateId:c.candidateId,snapshotId:c.snapshotId,sourceSeqs:c.sourceSeqs,summary:{summary}});
 const deps={engine:ctx.compaction,sessions:ctx.sessions};
 const outcome=async fn=>{try{return {value:await fn()};}catch(e){return {error:e.code||e.name,message:e.message};}};
 await run('candidate invalidates on ordinary assistant traffic',async()=>{
  const s=fixture('tail'),before=mod.listCandidates(s).candidates[0];
  addAssistant(s,'The agent received the candidate list and is preparing the compact call.');
  const after=mod.listCandidates(s).candidates[0];
  const result=await outcome(()=>mod.compactWithSummary(deps,s,params(before,'tail')));
  return {snapshotUnchanged:before.snapshotId===after.snapshotId,before:before.sourceSeqs,after:after.sourceSeqs,result};
 });
 await run('native Todo mapping loses completion, blocked status and persistent identity',async()=>{
  const s=new Session('audit-native-todo');
  s.append('todo/write',{todos:[],forge:true,forgeEvent:{type:'forge/task-boundary',data:{projectId:'p',taskId:102,activationId:'a',revision:1,bindingRevision:1,text:'active'}}});
  s.append('todo/write',{todos:[{content:'#1 finished',status:'completed'},{content:'#2 active',status:'in_progress'},{content:'#3 paused work [blocked]',status:'pending'}],forge:true,forgeMirror:{projectId:'p',eventRevision:7,bindingRevision:1}});
  return {focusTaskId:102,stage:mod.buildStageIndex(mod.readContextSnapshot(s))};
 });
 const doc='# Blueprint\n| ID | 工作包 | 依赖 | 交付 |\n| --- | --- | --- | --- |\n| CC01 | test | — | keep acceptance |\n';
 let engineWrites=0;
 const registered=[];
 host.installHostTools({effect(){},get:n=>ctx.get(n),tools:{register:t=>registered.push(t)}},async()=>({request:async msg=>{if(msg.action==='documents.rewrite')engineWrites++;return {markdown:doc};}}),defineTool);
 const contextTool=registered.find(t=>t.name==='forge_context'), blueprintTool=registered.find(t=>t.name==='forge_blueprint');
 await run('blueprint revise assigns to immutable module namespace',async()=>({
  extensible:Object.isExtensible(mod),
  result:await outcome(()=>blueprintTool.execute({action:'revise',documentId:'synthetic',expectedHash:mod.parseBlueprint(doc).sourceHash,revisedMarkdown:doc+'\nTidied note.',reason:'audit'})),engineWrites,
 }));
 await run('read ignores requested maxTokens on first page',async()=>{
  const s=fixture('read');const e=addAssistant(s,'Long historical block. '.repeat(5000));
  const block=mod.buildBlockIndex(s).bySeq.get(e.seq);
  const result=JSON.parse(await contextTool.execute({action:'read',blockId:block.blockId,maxTokens:100},{agent:{session:s}}));
  return {requestedMaxTokens:100,returnedChars:result.text?.length,pagesAssembled:result.pages,nextCursor:result.header?.nextCursor??null};
 });
 await run('successful compact cannot be replayed through public API',async()=>{
  const s=fixture('replay'),p=params(mod.listCandidates(s).candidates[0],'replay');
  const first=await mod.compactWithSummary(deps,s,p);
  const second=await outcome(()=>mod.compactWithSummary(deps,s,p));
  return {firstReceipt:first.receipt,second};
 });
 await run('unconfirmed durability becomes confirmed on transaction replay without flush',async()=>{
  const s=fixture('flush'),c=mod.listCandidates(s).candidates[0];let flushCalls=0;
  const d={engine:ctx.compaction,sessions:{flush:async()=>{flushCalls++;return false;}}};
  const input={operationId:'flush',candidate:c,summary:[{type:'text',text:'Short synthetic summary.'}],summaryText:'Short synthetic summary.',provider:'audit',model:'synthetic',maxTokens:1000,usage:{}};
  const first=await mod.commitCompaction(d,s,input),second=await mod.commitCompaction(d,s,input);
  return {first:{status:first.status,durability:first.durability},second:{status:second.status,durability:second.durability},flushCalls};
 });
 await run('no-gain caches source instead of source plus summary',async()=>{
  const s=fixture('gain'),c=mod.listCandidates(s).candidates[0],noGain=mod.createNoGainMemory(),d={...deps,noGain};
  const first=await outcome(()=>mod.compactWithSummary(d,s,params(c,'gain-long','X'.repeat(50000))));
  const shorter=await outcome(()=>mod.compactWithSummary(d,s,params(c,'gain-short')));
  const fresh=await mod.compactWithSummary(deps,s,params(c,'gain-fresh'));
  return {first,shorter,withoutPoisonedCache:fresh.receipt.status};
 });
 await run('shared production service lacks pressure source and summary delivery',async()=>{
  const s=fixture('pressure'),service=mod.getSharedPanelService();
  const request=service.requestSummary(s.id);
  return {status:service.handle(s).status().pressure,requestDelivered:request.deliveredAt,pending:service.pendingSummaries(s.id).length};
 });
 await run('second compaction may discard retained constraints of previous summary',async()=>{
  const s=fixture('recompact'),c=mod.listCandidates(s).candidates[0];
  const p=params(c,'recompact-first');p.summary.requirements=[{origin:'user',text:'MUST_PRESERVE_THIS_CONSTRAINT'}];
  const first=await mod.compactWithSummary(deps,s,p);
  for(let i=0;i<10;i++)addAssistant(s,'Later synthetic work. '.repeat(100));
  const c2=mod.listCandidates(s).candidates.find(c=>c.sourceSeqs.some(seq=>s.eventAt(seq)?.data?.source?.kind==='compact-checkpoint'));
  if(!c2)return {first:first.receipt.status,noSummaryCandidate:true};
  const p2=params(c2,'recompact-second','All prior work was investigated.');p2.summary.requirements=[{origin:'user',text:'Continue the work.'}];
  const second=await mod.compactWithSummary(deps,s,p2);
  const live=JSON.stringify(s.deriveMessages());
  return {first:first.receipt.status,second:second.receipt.status,retainedRequirementInLiveContext:live.includes('MUST_PRESERVE_THIS_CONSTRAINT'),originalStillInLog:JSON.stringify(s.snapshotEvents()).includes('MUST_PRESERVE_THIS_CONSTRAINT')};
 });
 await run('CRLF blueprint outline hash cannot be used by revision plan',async()=>{
  const crlf=doc.replaceAll('\n','\r\n');
  return {result:await outcome(()=>mod.createBlueprintVault().plan('doc',crlf,mod.parseBlueprint(crlf).sourceHash,crlf+'\r\nNote','audit'))};
 });
 await ctx.fiber.dispose();await root.fiber.dispose();
 fs.writeFileSync(path.join(__dirname,'report.json'),JSON.stringify(report,null,2));
 console.log(JSON.stringify(report,null,2));
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
