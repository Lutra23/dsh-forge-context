'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {pathToFileURL}=require('node:url');
test('official desktop Session and compaction regression',async t=>{
 const kernelRoots=[process.env.DSH_KERNEL_ROOT,'D:/DSH-NEXT/DSH NEXT/resources/app.asar','D:/DSH/DSH Desktop/resources/app'].filter(Boolean);
 const kroot=kernelRoots.find(p=>fs.existsSync(p));
 if(!kroot||(kroot.endsWith('.asar')&&!process.env.DSH_TEST_NODE)){t.skip(`no importable DSH kernel (probed: ${kernelRoots.join(' | ')}; asar needs DSH_TEST_NODE=Electron)`);return;}
 const base=kroot+'/node_modules/@deepseek-ai/';
 const profileDir=process.env.DSH_PROFILE_DIR||path.join(os.homedir(),'.dsh/profiles/desktop');
 const seam=n=>import(pathToFileURL(base+n+'/lib/index.js'));
 const boot=await seam('dsh-app-boot'),{Context}=await seam('cordis'),{ModuleLoader}=await seam('cordis-plugin-loader');
 const {Session,SessionStore}=await seam('dsh-session'),{SessionProjectionRegistry}=await seam('dsh-session-projection'),{TokenMeter}=await seam('dsh-token-meter'),llm=await seam('dsh-llm');
 const root=new Context(),ctx=new Context();t.after(async()=>{await ctx.fiber.dispose();await root.fiber.dispose()});
 const profile=boot.loadProfileDirectory('dsh',profileDir,base+'dsh/package.json');
 await t.test('installed profile composes every installed guarded preset without replacing their other capabilities',async()=>require('./preset-coverage.cjs')(boot,profileDir,base));
 new boot.PluginPackages(root,{resolution:await boot.createRuntimeResolution({installAnchor:base+'dsh/package.json',profile})});
 const loader=ModuleLoader.fromInternal(),parent=pathToFileURL(profileDir+'/').href;
 const mod=await loader.import('@dsh-external/dsh-forge-context',parent,{});
 assert.equal(Object.getPrototypeOf(mod.default.prototype).constructor,(await seam('dsh-compaction-basic')).BasicCompactionEngine);
 for(const plugin of [SessionStore,SessionProjectionRegistry,TokenMeter,mod.default])await ctx.plugin(plugin);
 await new Promise(r=>setTimeout(r,0));ctx.on('session/flush',()=>{});
 const add=(s,text,content,step=1)=>s.append('assistant/message',{turn:1,step,message:{...llm.createAssistantMessage({content:content||[{type:'text',text}]}),source:{kind:'model',provider:'test',model:'offline'}},stream:[],usage:{inputTokens:1,outputTokens:1,totalTokens:2,cacheReadTokens:0}},{surfaceOp:'append'});
 let n=0;function fixture(){const s=ctx.sessions.create('reliability-'+(++n),{meta:{cwd:__dirname,agentPreset:'forge'}});s.append('turn/start',{turn:1});s.append('step/start',{turn:1,step:1});s.append('system/message',{turn:1,step:1,message:llm.createSystemMessage('Offline test')},{surfaceOp:'append'});s.append('user/message',llm.createUserMessage({content:[{type:'text',text:'Keep agreed requirements'}],source:{kind:'user'}}),{surfaceOp:'append'});for(let i=0;i<18;i++)add(s,'Evidence '+i+' '.repeat(2)+'historical text '.repeat(200));return s;}
 const params=(c,id,summary='Concise verified investigation.')=>({operationId:id,candidateId:c.candidateId,snapshotId:c.snapshotId,sourceSeqs:c.sourceSeqs,summary:{summary}}),deps={engine:ctx.compaction,sessions:ctx.sessions};
 await t.test('candidate survives ordinary traffic; public replay is idempotent and conflicts reject',async()=>{
  const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'ordinary');add(s,'Candidate read finished.');
  const newer=mod.listCandidates(s).candidates[0];assert.equal(newer.snapshotId,c.snapshotId);assert.notEqual(newer.candidateId,c.candidateId);
  assert.equal((await mod.compactWithSummary(deps,s,p)).receipt.status,'committed');const seq=s.seq;
  assert.equal((await mod.compactWithSummary(deps,s,p)).receipt.status,'committed');assert.equal(s.seq,seq);
  await assert.rejects(mod.compactWithSummary(deps,s,{...p,summary:{summary:'different'}}),{code:'OPERATION_CONFLICT'});
  const restored=new Session(s.id,JSON.parse(JSON.stringify(s.snapshotEvents())),s.header);
  assert.equal((await mod.compactWithSummary({...deps,sessions:{flush:async()=>true}},restored,p)).receipt.status,'committed');
 });
 await t.test('WP1: 新用户消息不再作废候选；被遮蔽仍拒且给 SPAN_SHADOWED',async()=>{
  // 仍然可用：新用户消息之后候选照样提交成功——这正是 WP1 要修的
  {
   const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'survive-user');
   s.append('user/message',llm.createUserMessage({content:[{type:'text',text:'Changed requirement'}],source:{kind:'user'}}),{surfaceOp:'append'});
   assert.equal((await mod.compactWithSummary(deps,s,p)).receipt.status,'committed');
  }
  // pin 仍然拒绝
  {
   const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'guard-pin');
   const d={...deps,pinnedSeqs:[c.sourceSeqs[0]]},before=s.seq;
   await assert.rejects(mod.compactWithSummary(d,s,p),e=>['STALE_SNAPSHOT','PROTECTED_RANGE'].includes(e.code));
   assert.equal(s.seq,before);
  }
  // 序列被 replace 遮蔽：必须是 SPAN_SHADOWED，且带最早失效 seq
  {
   const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'guard-replace');
   s.append('user/message',llm.createUserMessage({content:[{type:'text',text:'Replaced'}],source:{kind:'model'}}),{sourceEventSeqs:[c.sourceSeqs[0]],surfaceOp:{op:'replace',startSeq:c.sourceSeqs[0],endSeq:c.sourceSeqs[0]}});
   const before=s.seq;
   await assert.rejects(mod.compactWithSummary(deps,s,p),{code:'SPAN_SHADOWED'});
   assert.equal(s.seq,before);
  }
 });
 await t.test('durability false or throw never becomes confirmed until a flush succeeds',async()=>{
  const s=fixture(),p=params(mod.listCandidates(s).candidates[0],'flush');let count=0,flush=()=>false;
  const d={...deps,sessions:{flush:async()=>{count++;return flush()}}};
  for(let i=0;i<2;i++)assert.equal((await mod.compactWithSummary(d,s,p)).receipt.durability,'unconfirmed');
  flush=()=>{throw Error('disk failure')};assert.equal((await mod.compactWithSummary(d,s,p)).receipt.durability,'unconfirmed');
  flush=()=>true;assert.equal((await mod.compactWithSummary(d,s,p)).receipt.durability,'confirmed');assert.equal(count,4);
 });
 await t.test('NO_GAIN permits a revised shorter summary',async()=>{
  const s=fixture(),c=mod.listCandidates(s).candidates[0],d={...deps,noGain:mod.createNoGainMemory()};
  await assert.rejects(mod.compactWithSummary(d,s,params(c,'large','X'.repeat(50000))),{code:'NO_GAIN'});
  assert.equal((await mod.compactWithSummary(d,s,params(c,'small'))).receipt.status,'committed');
 });
 await t.test('three generations retain constraints, decisions and unresolved issues',async()=>{
  const s=fixture(),p=params(mod.listCandidates(s).candidates[0],'g1');p.summary.requirements=[{origin:'user',text:'Never alter the kernel'}];p.summary.openIssues=['Unresolved edge case'];p.summary.decisions=['Plugins only'];
  await mod.compactWithSummary(deps,s,p);
  for(let i=2;i<=3;i++){for(let j=0;j<12;j++)add(s,'Fresh long evidence '.repeat(200));const list=mod.listCandidates(s);const c=list.candidates.find(c=>c.sourceSeqs.some(seq=>s.eventAt(seq).data.source?.kind==='compact-checkpoint'));assert(c);assert.equal(c.containsPriorSummary,true,'T2 candidate must flag the checkpoint');assert.equal(c.distillRecommended,true);assert(list.distillationPolicy,'T2 policy must be present');assert(list.lastFold&&typeof list.lastFold.endSeq==='number','lastFold anchor');const r=await mod.compactWithSummary(deps,s,params(c,'g'+i));assert(r.summaryBlock.requirements.some(x=>x.text==='Never alter the kernel'));assert(r.summaryBlock.openIssues.includes('Unresolved edge case'));assert(r.summaryBlock.decisions.includes('Plugins only'));}
 });
 await t.test('supersededOpenIssues retires inherited issues in a later T2 generation',async()=>{
  const s=fixture(),p=params(mod.listCandidates(s).candidates[0],'retire-1');p.summary.openIssues=['Stale gate','Keep issue'];
  await mod.compactWithSummary(deps,s,p);
  for(let j=0;j<12;j++)add(s,'Fresh long evidence '.repeat(200));
  const c=mod.listCandidates(s).candidates.find(c=>c.containsPriorSummary);assert(c,'T2 candidate expected');
  const q=params(c,'retire-2');q.summary.openIssues=['Keep issue'];q.summary.supersededOpenIssues=['Stale gate'];
  const r=await mod.compactWithSummary(deps,s,q);
  assert.equal(r.summaryBlock.openIssues.includes('Stale gate'),false,'retired issue must not survive');
  assert.ok(r.summaryBlock.openIssues.includes('Keep issue'),'undeclared issue must survive');
 });
 await t.test('reference errors identify the exact field and stay bounded in the plain Error message',()=>{
  const c={sourceSeqs:[1430,1450,1461],sourceHash:'x',sourceRefs:[],parentBlockIds:[],spanContainsUserInput:false,spanHalted:false,hostTaskRefs:[]};
  const draft={summary:'Verified work.',requirements:[{origin:'project',text:'Keep requirement',sourceRefs:[1430]},{origin:'user',text:'Keep focus',sourceRefs:[1450,1460]}]};
  const review=mod.reviewSummary(draft,c);
  assert.deepEqual(review.refusals[0].invalidRefs,[1460]);assert.deepEqual(draft.requirements[1].sourceRefs,[1450,1460]);
  assert.throws(()=>mod.throwIfRefused(review),e=>e.code==='INVALID_SUMMARY'&&e.nextAction==='revise-summary'&&e.message.includes('requirements[1].sourceRefs')&&e.message.includes('1460')&&e.message.includes('step/start'));
  const many=mod.reviewSummary({summary:'Verified work.',requirements:Array.from({length:1000},()=>({origin:'project',text:'Keep',sourceRefs:Array.from({length:1000},(_,i)=>2000+i)}))},c);
  assert.equal(many.refusals[0].invalidRefs.length,8);assert.equal(many.refusals[0].invalidRefCount,1000);
  assert.throws(()=>mod.throwIfRefused(many),e=>e.message.length<2000&&e.detail.allRefusals.length===1000);
 });
 await t.test('a step event inside the numeric span is rejected without writes; a checked body reference then commits',async()=>{
  const s=fixture();s.append('step/end',{turn:1,step:1});const gap=s.append('step/start',{turn:1,step:2});
  for(let i=0;i<18;i++)add(s,'Additional historical evidence '.repeat(200),undefined,2);
  const list=mod.listCandidates(s),c=list.candidates[0];assert(list.referencePolicy.includes('精确成员'));
  assert(c.sourceSeqs[0]<gap.seq&&c.sourceSeqs.at(-1)>gap.seq);assert(!c.sourceSeqs.includes(gap.seq));
  const p=params(c,'bad-step-ref');p.summary.requirements=[{origin:'project',text:'Keep the actual requirement',sourceRefs:[c.sourceSeqs[0],gap.seq]}];
  const seq=s.seq;let writes=0;
  await assert.rejects(mod.compactWithSummary({engine:{offerAuthoredSummary(){writes++;throw Error('must not reach transaction')}},sessions:{flush(){writes++;throw Error('must not flush')}}},s,p),e=>e.code==='INVALID_SUMMARY'&&e.message.includes(String(gap.seq)));
  assert.equal(s.seq,seq);assert.equal(writes,0);assert.deepEqual(p.summary.requirements[0].sourceRefs,[c.sourceSeqs[0],gap.seq]);
  const corrected={...p,summary:{...p.summary,requirements:[{...p.summary.requirements[0],sourceRefs:[c.sourceSeqs[0]]}]}};
  const result=await mod.compactWithSummary(deps,s,corrected);assert.equal(result.receipt.status,'committed',JSON.stringify(result.receipt));assert.equal(result.receipt.durability,'confirmed');
  assert.equal(result.summaryBlock.requirements[0].text,'Keep the actual requirement');
  assert.deepEqual(result.summaryBlock.requirements[0].sourceRefs,[c.sourceSeqs[0]]);
 });
 await t.test('native Todo identity and boundary before span keep host task status and criteria',async()=>{
  const s=fixture();const e=s.append('todo/write',{todos:[{content:'#2 Active',status:'in_progress'}],forge:true,forgeTasks:[{id:102,seq:2,status:'blocked',revision:2,criteria:'Keep acceptance exact'}],forgeEvent:{type:'forge/task-boundary',data:{projectId:'p',taskId:102,activationId:'a',revision:2,bound:true,bindingRevision:1}}});
  for(let j=0;j<18;j++)add(s,'Task investigation '.repeat(200));
  const st=mod.buildStageIndex(mod.readContextSnapshot(s));assert.equal(st.items[0].id,102);assert.equal(st.items[0].status,'blocked');
  const c=mod.listCandidates(s).candidates[0],p=params(c,'task');p.summary.openIssues=['Still blocked'];p.summary.taskRefs=[{taskId:102,status:'done'}];
  const r=await mod.compactWithSummary(deps,s,p);assert.equal(r.summaryBlock.taskRefs.find(r=>r.taskId===102).status,'blocked');assert(r.summaryBlock.requirements.some(x=>x.text.includes('Keep acceptance exact')));
 });
 await t.test('bounded Unicode pages reconstruct exact text; invalid and impossible budgets terminate',()=>{
  const s=fixture(),text='中🙂文𠀀\\"\n'.repeat(2000),e=add(s,text),index=mod.buildBlockIndex(s),block=index.bySeq.get(e.seq);let cursor,actual='',pages=0;
  do {const p=mod.readPage(index,{blockId:block.blockId,cursor,maxTokens:31});assert(!p.invalid);assert(p.header.estTokens<=31);assert(JSON.stringify(p).length<=mod.PAGE_CHAR_BUDGET);actual+=p.items.filter(i=>i.seq===e.seq).map(i=>i.text).join('');cursor=p.header.nextCursor;assert(++pages<10000);}while(cursor?.blockSeq===e.seq);
  assert.equal(actual,text);assert.throws(()=>mod.readPage(index,{cursor:{blockSeq:e.seq,offset:NaN}}));
  const huge={...block,attachments:[{attachmentId:'x'.repeat(10000)}]};const heavy={...index,bySeq:new Map([[e.seq,huge]]),blocks:[huge]};assert(mod.readPage(heavy,{cursor:{blockSeq:e.seq,offset:0},maxTokens:1}).invalid);
 });
 await t.test('pins survive log reload and never create unknown session event types',()=>{
  const s=fixture(),seq=mod.listCandidates(s).candidates[0].sourceSeqs[0],service=mod.createPanelService();service.handle(s).pin(seq,'Keep this');
  const restored=new Session(s.id,JSON.parse(JSON.stringify(s.snapshotEvents())),s.header),fresh=mod.createPanelService();assert(fresh.handle(restored).status().pinned.some(p=>p.seq===seq));
  assert(!s.snapshotEvents().some(e=>e.type.startsWith('forge/')));assert.throws(()=>fresh.handle(restored).unpin(seq,999));
 });
 await t.test('pressure exhaustion pauses, unknown observes; summary cancellation is session-scoped',()=>{
  const reading=mod.readPressure({requestTokens:100,windowTokens:100,outputReserveTokens:200,source:'test',routeKey:'m'});assert.equal(mod.capacityVerdict(reading).action,'pause-flow');assert.equal(mod.capacityVerdict(mod.unavailable('unknown')).action,'observe');
  const service=mod.createPanelService(),r=service.requestSummary('a');assert(!service.cancelSummary(r.requestId,'b'));assert(service.cancelSummary(r.requestId,'a'));
 });
 await t.test('unreviewed manual and automatic compaction never touch history or call a model',async()=>{
  const s=fixture(),seq=s.seq;await assert.rejects(ctx.compaction.compactNow({session:s},new AbortController().signal),{code:'ENGINE_UNAVAILABLE'});assert.equal(await ctx.compaction.compactIfNeeded({session:s},'pressure'),null);assert.equal(s.seq,seq);
 });
 await t.test('summary shape and provenance checks reject invalid references; evidence claims stay declared',()=>{
  const c={sourceSeqs:[2],sourceHash:'x',sourceRefs:[],parentBlockIds:[],spanContainsUserInput:false,spanHalted:false,hostTaskRefs:[]};
  assert(mod.reviewSummary({summary:'ok',requirements:[{origin:'user',text:'x',sourceRefs:[999]}]},c).refusals.length);
  assert(mod.reviewSummary({summary:'ok',requirements:[null]},c).refusals.length);
  assert.equal(mod.reviewSummary({summary:'ok',evidenceRefs:[{path:'a',validity:'current'}]},c).block.evidenceRefs[0].validity,'declared');
 });
 await t.test('real host tools: candidates → tool result → compact, paged reads and engine scope',async()=>{
  const host=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),registered=[];
  const {defineTool}=await seam('dsh-tools');let allowedAgent;
  host.installHostTools({effect(){},get:n=>n==='agentPresets'?{serviceFor:(agent,name)=>{assert.equal(name,'compaction');return agent===allowedAgent?ctx.compaction:undefined}}:ctx.get(n),tools:{register:tool=>registered.push(tool)}},()=>{throw Error('unexpected engine RPC')},defineTool,{sync:async()=>{}});
  const tool=registered.find(t=>t.name==='forge_context'),s=fixture(),agent={session:s,ctx};
  allowedAgent=agent;
  const callId='call-candidates';add(s,'',[{type:'tool-call',id:callId,name:'forge_context',arguments:{action:'candidates'}}]);
  const call=s.append('tool/call',{turn:1,step:1,name:'forge_context',callId,arguments:{action:'candidates'}});
  const result=await tool.execute({action:'candidates'},{agent});const c=JSON.parse(result).candidates[0];
  s.append('tool/result',{turn:1,step:1,message:{role:'tool',id:'result-candidates',isError:false,content:[{type:'text',text:result}],source:{kind:'tool',callId},toolCallId:callId}},{surfaceOp:'append',sourceEventSeqs:[call.seq]});
  assert.equal(JSON.parse(await tool.execute({action:'compact',...params(c,'host-tool')},{agent})).receipt.status,'committed');
  const e=add(s,'Large text '.repeat(10000)),block=mod.buildBlockIndex(s).bySeq.get(e.seq);const page=JSON.parse(await tool.execute({action:'read',blockId:block.blockId,maxTokens:100},{agent}));assert(page.header.estTokens<=100);assert(page.header.nextCursor);assert(page.items[0].text.length<1000);
  assert(String(await tool.execute({action:'compact',...params(c,'wrong-scope')},{agent:{session:s,ctx:{get:()=>({})}}})).includes('Error ['));
 });
 await t.test('runtime delivery is cancellable until append, busy requests wait and notices replace safely',async()=>{
  const runtime=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/context-runtime.js')).href,parent,{}),panel=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/context-panel.cjs')).href,parent,{});
  const hooks=new Map(),cleanups=[],s=fixture(),service=mod.getSharedPanelService(),sent=[],calls=[];let tokens=560,route={provider:'mock',model:'small',maxTokens:0};
  s.requestHeader=()=>({config:route});
  const agent={session:s,status:'busy',followup:m=>sent.push(m)};
  const fake={on:(name,fn)=>hooks.set(name,fn),effect:fn=>cleanups.push(fn()),logger:{warn(){}},get:name=>({compaction:ctx.compaction,tokenMeter:{measure:()=>({totalTokens:tokens,baseline:{kind:'synthetic'}})},llm:{resolveModelInfo:async()=>({context:{contextWindow:1000},defaultMaxTokens:0})}}[name])};agent.ctx=fake;
  runtime.installContextRuntime(fake,async()=>({request:async m=>{calls.push(m);return {}}}),{sync:async()=>{}});
  const run=(messages=[],signal=new AbortController().signal)=>hooks.get('agent/pre-step')({agent,messages,signal},async()=>({kind:'enter',messages}));
  const request=await panel.handleContextPanel(new Map([[s.id,agent]]),{action:'context.request-summary',params:{sessionId:s.id}});assert.equal(sent.length,0);
  let decision=await run();assert(decision.messages.some(m=>m.source.kind==='forge-context-request'));assert.equal(service.pendingSummaries(s.id).length,1);
  assert(service.cancelSummary(request.requestId,s.id));assert.equal((await run([runtime.summaryRequestMessage(request)])).kind,'reject');
  agent.status='idle';const second=await panel.handleContextPanel(new Map([[s.id,agent]]),{action:'context.request-summary',params:{sessionId:s.id}});assert.equal(sent.length,1);
  decision=await run(sent);const message=decision.messages.find(m=>m.source.kind==='forge-context-request');const event=s.append('user/message',message,{surfaceOp:'append'});hooks.get('session/event')(s,event);await new Promise(r=>setTimeout(r,0));assert.equal(service.pendingSummaries(s.id).length,0);
  // Persist a prior notice, then change the pressure band to exercise native replacement metadata.
  s.append('user/message',{id:'old-notice',role:'user',source:{kind:'forge-context-notice'},content:[{type:'text',text:'old pressure'}]},{surfaceOp:'append'});
  tokens=900;decision=await run([{id:'human',role:'user',source:{kind:'user'},content:[]}]);assert(calls.some(c=>c.input.capacity));assert(s.snapshotEvents().some(e=>e.data.source?.kind==='forge-context-retired'));
  assert.equal((await run([{source:{kind:'forge-flowlock'}}])).kind,'reject');
  const aborted=new AbortController();aborted.abort();const third=service.requestSummary(s.id);await run([],aborted.signal);assert.equal(service.pendingSummaries(s.id)[0].requestId,third.requestId);service.cancelSummary(third.requestId,s.id);
  const baseline=await runtime.measureContext(fake,agent);assert.equal(baseline.reading.value.windowTokens,1000);
  const oldGet=fake.get;fake.get=name=>name==='llm'?{resolveModelInfo:async()=>{route={...route,model:'changed'};return {context:{contextWindow:2000}}}}:oldGet(name);
  assert.equal((await runtime.measureContext(fake,agent)).reading.state,'unavailable');
  for(const cleanup of cleanups)cleanup();
 });
 await require('./auto-tidy.cjs')(t,{mod,loader,parent,fixture,ctx,params,seam});
 await require('./scoped-engine.cjs')(t,{seam,ctx,boot,profileDir,base,loader,parent,fixture,params});
 await require('./audit-tools.cjs')(t,{mod,fixture,add,params,deps,ctx,loader,parent,seam});
 await require('./cost-controls.cjs')(t,{mod,fixture,add,params,deps,ctx,loader,parent,seam});
 await require('./validation-layer.cjs')(t,{mod,ctx,seam,deps});
 await require('./transaction-attribution.cjs')(t,{mod,ctx,seam});
 await require('./release-fixes.cjs')(t,{mod});
 await require('./user-messages.cjs')(t,{mod,ctx,seam,deps,loader,parent});
 await t.test('optimizer mutation hooks bypass Forge and unknown scopes, other presets retain behavior',async()=>{
  const {guardForgeContext}=await import('../scripts/optimizer-forge-guard.js');const hooks=new Map();let invoked=0,nextCount=0;
  const original={on:(n,f)=>hooks.set(n,f),off:(n,f)=>assert.equal(hooks.get(n),f)};const guarded=guardForgeContext(original);
  for(const name of ['agent/pre-step','agent/status','tools/execute','tools/post-execute']){const handler=()=>++invoked;guarded.on(name,handler);
   for(const preset of ['forge','nova-forge','standard','ptc','minimal','cordis',undefined])await hooks.get(name)({agent:{session:{header:{agentPreset:preset}}}},()=>{nextCount++;return {kind:'enter'}});
   assert.equal(invoked,0);hooks.get(name)({agent:{session:{header:{agentPreset:'chat'}}}});assert.equal(invoked,1);invoked=0;guarded.off(name,handler);
  }assert.equal(nextCount,28);
 });
});
