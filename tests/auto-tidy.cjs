'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),{pathToFileURL}=require('node:url');
module.exports=async function testAutomatic(t,{mod,loader,parent,fixture,ctx,params,seam}){
 const read=(tokens,window=1_000_000,route='test/model')=>mod.readPressure({requestTokens:tokens,windowTokens:window,outputReserveTokens:8192,source:'mock',routeKey:route});
 await t.test('阈值全部是模型窗口的百分比，小窗口按可用容量收敛',()=>{
  // 分母是窗口，比例是人话：30% 提醒 / 35% 自动整理 / 40% 必须整理 / 50% 上限。
  for(const [n,stage] of [[299999,'ok'],[300000,'remind'],[349999,'remind'],[350000,'auto-tidy'],[399999,'auto-tidy'],[400000,'prefer-tidy'],[499999,'prefer-tidy'],[500000,'capacity']])assert.equal(mod.capacityVerdict(read(n)).stage,stage,n+' 应属于 '+stage);
  assert.deepEqual(mod.workBudget(read(100).value),{limit:500000,remind:300000,autoTidy:350000,preferTidy:400000,stop:500000,targetLow:150000,targetHigh:200000});
  // 小窗口同样按窗口比例：128K × 50% = 64,000，低于容量 113,408，因此以 64,000 为准。
  const small=read(100,128000);assert.equal(mod.workBudget(small.value).limit,64000);assert.equal(mod.workBudget(small.value).autoTidy,44800);
  assert.equal(read(100,null).state,'unavailable');assert.equal(mod.readPressure({requestTokens:1,windowTokens:100,source:'test',routeKey:'x',outputReserveTokens:200}).value.effectiveBudgetTokens,-105);
 });
 await t.test('WP13: 达标即停——及格线含 2% 容差，needTokens 与周期完成判据同源',()=>{
  const read=(tokens)=>mod.readPressure({requestTokens:tokens,windowTokens:1_000_000,outputReserveTokens:8192,source:'mock',routeKey:'probe'});
  const budget=mod.workBudget(read(201752).value);
  assert.equal(budget.targetHigh,200000);
  // 2026-10-20 现场：201,752 距及格线 0.88%，旧严格判据要它再压一轮。
  assert.equal(mod.reachedTargetHigh(budget,201752),true,'差 0.88% 视为达标，不再号召下探');
  assert.equal(mod.reachedTargetHigh(budget,204000),true,'容差带内仍算达标');
  assert.equal(mod.reachedTargetHigh(budget,205000),false,'超出容差要如实报未达标');
  assert.equal(mod.reachedTargetHigh(budget,null),false,'没有读数不能说达标');

  // 同源：status 说达标时，auto-tidy 也必须能收尾；反之亦然。
  const tidy=new mod.AutoTidy();tidy.observe(read(360000));tidy.start();
  tidy.committed({status:'committed',durability:'confirmed',operationId:'t1'},360000,201752,tidy.view().generation);
  tidy.observe(read(201752));
  assert.equal(tidy.view().phase,'completed','201,752 应当直接收尾，而不是继续压');
  assert(!tidy.blocksEngineering());
 });

 await t.test('WP13: 摘要正文再长，preview 也只回结论与计数',()=>{
  const read=(tokens)=>mod.readPressure({requestTokens:tokens,windowTokens:1_000_000,outputReserveTokens:8192,source:'mock',routeKey:'probe'});
  const p=read(201752);
  const r=mod.statusReport.call(null,{surface:{nodes:[]},snapshotEvents:()=>[],seq:0},{pressure:()=>p});
  // 达标态下 next 必须让调用方停手，而不是继续报缺口。
  assert.equal(r.next.needTokens,0,'达标后 needTokens 归零');
  assert(r.next.optionalDeepTokens>0,'下探空间仍如实给出作参考');
  assert.match(r.next.hint,/已达标|正常干活/);
  assert.doesNotMatch(r.next.hint,/\$\{/,'文案里不该残留未替换的模板占位符');
  // WP14: 空表面没有增长，锚点也应为空；窗口比来自同一份 pressure 读数。
  assert.equal(r.growthSinceLastFold.tokens,0,'空表面没有可折叠增量');
  assert.equal(r.growthSinceLastFold.lastFoldEndSeq,null,'没有摘要时不该编造锚点');
  assert.equal(r.growthSinceLastFold.ready,false);
  assert.equal(r.growthSinceLastFold.thresholdTokens,50000);
  assert.equal(r.growthSinceLastFold.windowRatio,201752/1000000);
  assert.equal(r.growthSinceLastFold.windowGateReady,false,'20% 窗口未过 45% 参考门');
 });

 await t.test('only confirmed receipts with real measured gain release maintenance; replay does not count twice',()=>{
  const tidy=new mod.AutoTidy();tidy.observe(read(360000));assert(tidy.start());const gen=tidy.view().generation;
  tidy.observe(read(140000));assert.equal(tidy.view().phase,'active','lower token count alone is not completion');
  const receipt={status:'committed',durability:'confirmed',operationId:'op1'};
  tidy.committed(receipt,360000,230000,gen);tidy.committed(receipt,360000,230000,gen);assert.equal(tidy.view().commits,1);
  tidy.observe(read(230000));assert(tidy.active());tidy.beginCompact();tidy.observe(read(140000));assert(tidy.active(),'panel measurement during an unconfirmed second transaction cannot complete maintenance');tidy.committed({...receipt,operationId:'op2'},230000,140000,gen);tidy.observe(read(140000));assert.equal(tidy.view().phase,'completed');assert(!tidy.blocksEngineering());
  const bad=new mod.AutoTidy();bad.observe(read(360000));bad.start();bad.committed({status:'needs-reconciliation',durability:'unconfirmed',operationId:'x'},360000,140000,bad.view().generation);bad.observe(read(140000));assert.equal(bad.view().phase,'paused');
 });
 await t.test('25万 only reminds; one bounded finishing grace ends by step, deadline, completion or 40万',()=>{
  const context=key=>({unfinishedTask:true,stepKey:key});
  let now=1000;const fresh=()=>{const x=new mod.AutoTidy(()=>now);x.observe(read(360000));return x};
  const remind=fresh();remind.observe(read(250000));assert(!remind.start(false,context('1')));assert(!remind.blocksEngineering());assert(remind.allowsTool('todo_write'));
  const steps=fresh();assert(!steps.start(false,context('1')));assert.equal(steps.view().phase,'deferred');assert(!steps.blocksEngineering());
  for(let i=0;i<20;i++){steps.observe(read(355000));steps.start(false,context('1'));steps.blocksEngineering();}assert.equal(steps.view().deferral.steps,1);
  assert(!steps.start(false,context('2')));assert(!steps.start(false,context('3')));assert(steps.start(false,context('4')));assert(steps.blocksEngineering());assert(!steps.view().manual);
  const timed=fresh();timed.start(false,context('1'));const expires=timed.view().deferral.expiresAt;now+=119999;assert(!timed.blocksEngineering());assert.equal(timed.view().deferral.expiresAt,expires);now++;assert(timed.blocksEngineering());assert(timed.active());
  const forced=fresh();forced.start(false,context('1'));forced.observe(read(400000));assert(forced.active());assert(forced.blocksEngineering());
  const finished=fresh();finished.start(false,context('1'));assert(finished.start(false,{unfinishedTask:false,stepKey:'2'}));
  const manual=fresh();manual.start(false,context('1'));assert(manual.start(true));assert(manual.view().manual);
  const bounce=fresh();bounce.start(false,context('1'));bounce.observe(read(290000));assert.equal(bounce.view().phase,'idle');bounce.observe(read(360000));assert(bounce.start(false,context('2')),'brief pressure dip cannot refresh grace');
  const route=fresh();route.start(false,context('1'));route.observe(read(360000,1000000,'changed'));assert.equal(route.view().phase,'paused');assert(!route.start(false,context('2')));
  const cancelled=fresh();cancelled.start(false,context('1'));cancelled.pause('User cancelled');assert(!cancelled.start(false,context('2')));assert(cancelled.blocksEngineering());
 });
 await t.test('failures retain bounded reason and step; invalid measurements cannot count as reclaimed tokens',()=>{
  const x=new mod.AutoTidy();x.observe(read(360000));x.start();x.step('1:2');
  x.failed('摘要引用错误',{code:'BATCH_FAILED',tool:'forge_context',action:'compact'});
  const row=x.view().failureHistory[0];assert.equal(row.step,'1:2');assert.equal(row.code,'BATCH_FAILED');assert.equal(row.reason,'摘要引用错误');row.reason='mutated';assert.equal(x.view().failureHistory[0].reason,'摘要引用错误');
  // C6: INVALID_SUMMARY proves zero writes, so it is booked apart from failures
  // instead of consuming the failure budget.
  x.failed('摘要引用错误',{code:'INVALID_SUMMARY',tool:'forge_context',action:'compact'});
  assert.equal(x.view().failureHistory.length,1);assert.equal(x.view().refusalHistory.length,1);
  x.committed({status:'committed',durability:'confirmed',operationId:'nan'},NaN,140000,x.view().generation);assert.equal(x.view().commits,0);assert.equal(x.view().measuredRequestReductionTokens,0);assert.equal(x.view().failureHistory[1].code,'NO_MEASURED_GAIN');
 });
 await t.test('stalls, failures, empty candidates, time and continuation budgets stop a noncooperating agent',()=>{
  const fresh=clock=>{const x=new mod.AutoTidy(clock);x.observe(read(360000));x.start();return x};
  const idle=fresh();for(let i=0;i<mod.TIDY_LIMITS.maxIdleSteps;i++)idle.step('step'+i);assert.equal(idle.view().phase,'paused');assert(!idle.start());
  const failed=fresh();for(let i=0;i<3;i++)failed.failed('NO_GAIN');assert.equal(failed.view().phase,'paused');
  const empty=fresh();empty.candidates(0);assert.equal(empty.view().phase,'paused');
  let now=1000;const timed=fresh(()=>now);now+=600000;timed.step('x');assert.equal(timed.view().phase,'paused');
  const loops=fresh();assert(loops.continuation('0'));assert(!loops.continuation('0'));for(let i=1;i<=8;i++)loops.continuation(String(i));assert.equal(loops.view().phase,'paused');
  const noGain=fresh();for(let i=0;i<3;i++)noGain.committed({status:'committed',durability:'confirmed',operationId:String(i)},360000,360000,noGain.view().generation);assert.equal(noGain.view().phase,'paused');
 });
 await t.test('pause cancels in-flight work, route changes and old generations cannot resume; 500K needs an explicit request',()=>{
  const x=new mod.AutoTidy();x.observe(read(510000));assert(!x.start());assert(x.start(true));const gen=x.view().generation,signal=x.signal();x.pause('user');assert(signal.aborted);
  x.committed({status:'committed',durability:'confirmed',operationId:'old'},510000,140000,gen);assert.equal(x.view().commits,0);assert(!x.start());assert(x.start(true));
  x.observe(read(510000,1_000_000,'other'));assert.equal(x.view().phase,'paused');
  x.observe(read(950000));assert(!x.start(true));x.observe(read(140000));assert(!x.start(true));assert.equal(x.view().phase,'idle');
  const active=new mod.AutoTidy();active.observe(read(360000));active.start();active.observe(mod.unavailable('no meter'));assert.equal(active.view().phase,'paused');
 });
 await t.test('maintenance tool gate allows bounded context access and read-only inspection tools, but refuses writes, Todo completion, shell and subagents',()=>{
  const x=new mod.AutoTidy();x.observe(read(360000));x.start();
  for(const [name,args] of [['forge_context',{action:'read'}],['forge_context',{action:'evidence',paths:['file.txt']}],['forge_context',{action:'compact'}],['forge_blueprint',{action:'outline'}],['project_forge',{command:'GetProject'}],['dailynote_read',{action:'read'}],['lightmemo',{query:'mirror'}],['code_searcher',{query:'mirror'}],['everything_search',{query:'*.js'}],['universal_read',{filePath:'C:/a.txt'}],['ctx_meter',{}],['skill',{name:'forge-workflow'}],['emoji',{command:'send',name:'点赞'}]])assert(x.allowsTool(name,args),name);
  for(const [name,args] of [['todo_write',{}],['todo_checkpoint',{}],['shell',{}],['subagent_fork',{}],['project_forge',{command:'EditCode'}],['project_forge',{command:'TaskAction',taskAction:'complete'}],['forge_context',{action:'unpin'}],['forge_blueprint',{action:'revise'}],['universal_read',{url:'https://example.com',mode:'download'}],['emoji',{command:'use',pack:'feiyu'}]])assert(!x.allowsTool(name,args),name);
  x.pause('user');assert(!x.allowsTool('forge_context',{action:'compact'}));assert(x.allowsTool('forge_context',{action:'search'}));assert(x.allowsTool('dailynote_read',{action:'read'}));
 });
 await t.test('WP4: 闸门拒绝只计零写 refusal，不烧失败预算也不触发连拒熔断',()=>{
  const x=new mod.AutoTidy();x.observe(read(360000));x.start();
  const before=x.view();
  for(let i=0;i<6;i++)x.gateRefused('维护期拦截写入',{tool:'project_forge',action:'EditCode'});
  const after=x.view();
  assert.equal(after.failures,before.failures,'闸门拒绝不得计入 failures');
  assert.equal(after.refusals,before.refusals+6,'每次拦截都要被记下来');
  assert.equal(after.phase,'active','连拒六次也不该熔断——闸门不是在跟整理打架');
 });
 const runtime=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/context-runtime.js')).href,parent,{});
 const panel=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/context-panel.cjs')).href,parent,{});
 function setup(preset='nova-forge'){
  const hooks=new Map(),cleanups=[],s=fixture(),injected=[],calls=[],bridge={sync:async()=>{}},meter={tokens:360000,window:1_000_000,resolve:null};s.requestHeader=()=>({config:{provider:'mock',model:'1M',maxTokens:8192}});
  const fake={on:(n,f)=>hooks.set(n,f),effect:fn=>cleanups.push(fn()),logger:{warn(){}},get:n=>({compaction:ctx.compaction,agentPresets:{composedPreset:()=>preset},tokenMeter:{measure:()=>({totalTokens:meter.tokens,baseline:{kind:'synthetic'}}),estimateMessage:()=>100},llm:{resolveModelInfo:async()=>{if(meter.resolve)await meter.resolve();return {context:{contextWindow:meter.window}}}}}[n])};
  const agent={session:s,ctx:fake,inbox:{nextStep:[],nextTurn:[]},inject:m=>injected.push(m),followup:m=>injected.push(m),status:'busy'};
  runtime.installContextRuntime(fake,async()=>({request:async m=>{calls.push(m);return {}}}),bridge);
  const run=(messages=[],step=1)=>hooks.get('agent/pre-step')({agent,messages,turn:1,step,signal:new AbortController().signal},async()=>({kind:'enter',messages}));
  t.after(()=>cleanups.reverse().forEach(fn=>fn()));
  return {hooks,s,agent,bridge,meter,run,injected,calls,tidy:mod.getSharedPanelService().automaticOf(s.id)};
 }
 await t.test('ordinary standard, minimal, PTC and Cordis tasks automatically tidy without a project or a flow daemon',async()=>{
  for(const preset of ['standard','minimal','ptc','cordis']){
   const x=setup(preset);x.bridge.needsSync=()=>false;await x.run();assert(x.tidy.active(),preset);assert.equal(x.calls.length,0,'no Forge daemon dependency');
   assert(await x.bridge.contextRuntime.stopping(x.agent));assert.equal(x.injected.length,1);
   x.meter.tokens=510000;await x.run([],2);assert.equal(x.tidy.view().phase,'paused');assert.equal((await x.run([],3)).kind,'reject','paused tool loops cannot spend unbounded model calls');
  }
 });
 await t.test('runtime reads host Todo state for grace, leaves finishing tools usable, and admits maintenance by fourth step',async()=>{
  const x=setup('standard');x.bridge.needsSync=()=>false;x.s.append('todo/write',{todos:[{content:'Finish verification',status:'in_progress'}]});
  const first=await x.run([],1);assert.equal(x.tidy.view().phase,'deferred');assert(!first.messages.some(m=>m.source.kind==='forge-context-auto'));
  await x.bridge.contextRuntime.guardTool({agent:x.agent,name:'todo_write',arguments:{}});
  await x.run([],2);await x.run([],3);const fourth=await x.run([],4);assert(x.tidy.active());assert(fourth.messages.some(m=>m.source.kind==='forge-context-auto'));
  await x.bridge.contextRuntime.guardTool({agent:x.agent,name:'forge_context',arguments:{action:'evidence',paths:['file.txt']}});
  await assert.rejects(x.bridge.contextRuntime.guardTool({agent:x.agent,name:'pwsh',arguments:{command:'private command must not be logged'}}),{code:'CONTEXT_MAINTENANCE'});
  const refusal=x.tidy.view().refusalHistory[0];assert.equal(refusal.tool,'pwsh');assert(!JSON.stringify(refusal).includes('private command'));
  const y=setup('minimal');y.bridge.needsSync=()=>false;y.s.append('todo/write',{todos:[{content:'Finish verification',status:'in_progress'}]});await y.run();y.s.append('todo/write',{todos:[{content:'Finish verification',status:'completed'}]});await y.run([],2);assert(y.tidy.active());
 });
 await t.test('capacity disarms official goal without requiring Forge and preset switching stops old maintenance',async()=>{
  const x=setup('standard');x.bridge.needsSync=()=>false;let disarmed=0;const oldGet=x.agent.ctx.get;
  x.agent.ctx.get=n=>n==='goals'?{get:()=>({activation:'armed'}),disarm:()=>disarmed++}:oldGet(n);
  x.meter.tokens=410000;await x.run();assert.equal(disarmed,1);assert.equal(x.calls.length,0);assert(x.tidy.active());
  const nextGet=x.agent.ctx.get;x.agent.ctx.get=n=>n==='agentPresets'?{composedPreset:()=> 'minimal'}:nextGet(n);
  await x.run([],2);assert.equal(x.tidy.view().phase,'paused');
  assert.equal(mod.bypassDecision({preset:'standard',sessionBound:false,feature:'compaction-driver'}).decision,'bypass');
 });
 await t.test('runtime starts at a safe point, bounds noncompliance, replaces flow continuation, and invalidates cancelled messages',async()=>{
  const x=setup();let d=await x.run();assert(x.tidy.active());const msg=d.messages.find(m=>m.source.kind==='forge-context-auto');assert(msg);
  x.s.append('user/message',msg,{surfaceOp:'append'});d=await x.run([],2);assert(!d.messages.some(m=>m.source.kind==='forge-context-auto'),'no maintenance prompt per tool step');
  assert(await x.bridge.contextRuntime.stopping(x.agent));assert.equal(x.injected.length,1);assert.equal(x.injected[0].source.kind,'forge-context-auto');assert(!x.calls.some(c=>c.input.stopping));
  await assert.rejects(x.bridge.contextRuntime.guardTool({agent:x.agent,name:'todo_write',arguments:{}}),{code:'CONTEXT_MAINTENANCE'});
  await panel.handleContextPanel(new Map([[x.s.id,x.agent]]),{action:'context.pause-tidy',params:{sessionId:x.s.id}});assert.equal((await x.run(x.injected,3)).kind,'reject');assert(await x.bridge.contextRuntime.stopping(x.agent));
  assert(x.calls.some(c=>c.method==='goal.tick'&&c.input.capacity));assert(x.calls.some(c=>c.method==='flow.tick'&&c.input.capacity));
 });
 await t.test('350K pauses both engineering schedulers, 500K refuses automatic work but manual cleanup remains possible',async()=>{
  const x=setup();x.meter.tokens=405000;await x.run();assert(x.tidy.active());assert(x.calls.some(c=>c.method==='goal.tick'&&c.input.capacity));assert(x.calls.some(c=>c.method==='flow.tick'&&c.input.capacity));
  x.meter.tokens=510000;assert.equal((await x.run([{id:'flow',source:{kind:'goal-flow'},content:[]}],2)).kind,'reject');assert(!x.tidy.active());
  await panel.handleContextPanel(new Map([[x.s.id,x.agent]]),{action:'context.request-summary',params:{sessionId:x.s.id}});await x.run([],3);assert(x.tidy.active());assert(x.tidy.view().manual);
 });
 await t.test('user interruption and cancellation while model metadata awaits cannot revive old cleanup',async()=>{
  const x=setup();await x.run();await x.run([{id:'u',role:'user',source:{kind:'user'},content:[{type:'text',text:'stop'}]}],2);assert.equal(x.tidy.view().phase,'paused');
  const request=await panel.handleContextPanel(new Map([[x.s.id,x.agent]]),{action:'context.request-summary',params:{sessionId:x.s.id}});
  let release;let reached;const entered=new Promise(r=>reached=r);x.meter.resolve=()=>{reached();return new Promise(r=>release=r)};
  const pending=x.run([runtime.summaryRequestMessage(request)],3);await entered;
  await panel.handleContextPanel(new Map([[x.s.id,x.agent]]),{action:'context.cancel-summary',params:{sessionId:x.s.id,requestId:request.requestId}});release();const d=await pending;
  assert(!x.tidy.active());assert(!d.messages?.some(m=>['forge-context-request','forge-context-auto'].includes(m.source?.kind)));
 });
 await t.test('real authored compact receipt and fresh host meter complete automatic maintenance',async()=>{
  const host=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),{defineTool}=await seam('dsh-tools');
  const x=setup();await x.run();const registered=[];
  const oldGet=x.agent.ctx.get;x.agent.ctx.get=n=>n==='sessions'?ctx.get('sessions'):n==='tokenMeter'?{measure:()=>({totalTokens:x.s.snapshotEvents().some(e=>e.type==='compaction/end')?140000:310000,baseline:{kind:'synthetic'}})}:oldGet(n);
  host.installHostTools({effect(){},get:n=>n==='agentPresets'?{serviceFor:()=>ctx.compaction}:x.agent.ctx.get(n),tools:{register:t=>registered.push(t)}},()=>{throw Error('no engine RPC')},defineTool,x.bridge);
  const tool=registered.find(t=>t.name==='forge_context'),c=JSON.parse(await tool.execute({action:'candidates'},{agent:x.agent})).candidates[0];
  const r=JSON.parse(await tool.execute({action:'compact',...params(c,'automatic-confirmed')},{agent:x.agent}));assert.equal(r.receipt.durability,'confirmed');assert.equal(r.automatic.phase,'completed');assert.equal(r.automatic.commits,1);assert.equal(r.automatic.reclaimedTokens,170000);
  assert.equal(r.hostMeasurement.metric,'host-request-delta');assert.equal(r.hostMeasurement.measuredRequestReductionTokens,170000);assert.equal(r.automatic.measuredRequestReductionTokens,170000);assert.equal(r.hostMeasurement.beforeTokens-r.hostMeasurement.afterTokens,170000);
 });
 await t.test('actual task bridge defers stopping and gates Todo before compatibility writes, including exhausted flow budget',async()=>{
  const {installTaskBridge}=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/task-bridge.js')).href,parent,{});
  const hooks=new Map(),cleanups=[],calls=[],s=fixture(),injected=[];let exhausted=false;
  s.requestHeader=()=>({config:{provider:'mock',model:'1M',maxTokens:8192}});
  const fake={on:(n,f)=>{const a=hooks.get(n)||[];a.push(f);hooks.set(n,a)},effect:fn=>cleanups.push(fn()),tools:{register(){}},logger:{warn(){}},get:n=>({compaction:ctx.compaction,tokenMeter:{measure:()=>({totalTokens:360000,baseline:{kind:'mock'}}),estimateMessage:()=>100},llm:{resolveModelInfo:async()=>({context:{contextWindow:1000000}})}}[n])};
  const agent={session:s,ctx:fake,inbox:{nextStep:[],nextTurn:[]},inject:m=>injected.push(m)};
  const client={request:async m=>{calls.push(m);return m.method.startsWith('goal.')?{decision:'none'}:{projectId:'test',todos:[],run:null,budget:exhausted}}};
  const bridge=installTaskBridge(fake,async()=>client,x=>x);runtime.installContextRuntime(fake,async()=>client,bridge);t.after(()=>cleanups.reverse().forEach(f=>f()));
  const run=async()=>{const payload={agent,messages:[],turn:1,step:1,signal:new AbortController().signal},chain=hooks.get('agent/pre-step');const at=i=>i===chain.length?Promise.resolve({kind:'enter',messages:[]}):chain[i](payload,()=>at(i+1));return at(0)};
  await run();const tidy=mod.getSharedPanelService().automaticOf(s.id);assert(tidy.active());
  let rawTodo=false;await assert.rejects(hooks.get('tools/execute')[0]({name:'todo_write',arguments:{todos:[]},agent},()=>{rawTodo=true}),{code:'CONTEXT_MAINTENANCE'});assert(!rawTodo);
  for(const h of hooks.get('agent/turn-stopping'))await h({agent,signal:new AbortController().signal});assert.equal(injected.length,1);assert(!calls.some(c=>c.input?.stopping),'neither goal nor flow can schedule competing work');
  exhausted=true;assert.equal((await run()).kind,'reject');assert.equal(tidy.view().phase,'paused');
 });
 await t.test('WP14: 讨论压缩插件不等于请求整理——提问句不得被当命令',async()=>{
  // 2026-10-20 现场：主人每问一次「压缩插件」，旧正则就把整句读成「帮我压缩」，
  // 于是 20 万（未到 35 万阈值）就弹维护指令，代次一路涨到 5。这些就是他的原话。
  const asks=[
   '你先告诉我，现在这个压缩插件压缩的时候需要 AI 动脑子的地方在哪里？',
   '现在这个压缩插件的原理，以及压缩后形成的这个摘要有哪些数据来源，都给我好好的解释一遍。',
   '你把这个压缩插件问题输出出来给我，我去另一个会话修',
   '为什么压缩之后摘要里会有这些令牌？',
  ];
  for(const text of asks){
   const x=setup();x.meter.tokens=210000;
   const out=await x.run([{id:'u-ask',role:'user',source:{kind:'user'},content:[{type:'text',text}]}],1);
   assert.equal(out.kind,'enter',text);
   assert(!x.tidy.active(),'提问不是命令：'+text);
   assert.equal(x.tidy.view().phase,'idle',text);
  }
  // 反向：真命令句仍须启动，否则修掉误判的代价是把功能一起删了。
  for(const text of ['主动压缩一下','帮我压缩一下','整理上下文','compact']){
   const x=setup();x.meter.tokens=210000;
   await x.run([{id:'u-cmd',role:'user',source:{kind:'user'},content:[{type:'text',text}]}],1);
   assert(x.tidy.active(),'命令句仍须启动：'+text);
   assert(x.tidy.view().manual,text);
  }
 });

 await t.test('user chat interruption allows multi-step read-only follow-up in the same turn, chat tidy request starts manual tidy, and sync failure degrades gracefully',async()=>{
  const x=setup();await x.run([],1);assert(x.tidy.active());
  // User interrupts at 310k asking for a handoff report, calls dailynote_read in step 2, then replies in step 3.
  const step2=await x.run([{id:'u-handoff',role:'user',source:{kind:'user'},content:[{type:'text',text:'你把这个压缩插件问题输出出来给我，我去另一个会话修'}]}],2);
  assert.equal(step2.kind,'enter');assert.equal(x.tidy.view().phase,'paused');
  await x.bridge.contextRuntime.guardTool({agent:x.agent,name:'dailynote_read',arguments:{action:'read',url:'DSH工程档案/test.txt'}});
  const step3=await x.run([],3);assert.equal(step3.kind,'enter','follow-up step after read-only tool in user turn must not be rejected');
  await x.bridge.contextRuntime.stopping(x.agent);
  assert.equal((await x.run([],4)).kind,'reject','once the user turn stops, autonomous steps stay rejected while paused');
  // User explicitly requests compaction in chat while paused at 310k: starts manual tidy.
  const tidyTurn=await x.run([{id:'u-tidy',role:'user',source:{kind:'user'},content:[{type:'text',text:'主动压缩一下'}]}],5);
  assert.equal(tidyTurn.kind,'enter');assert(x.tidy.active());assert(x.tidy.view().manual);
  // Host tool degrades gracefully when taskBridge.sync throws instead of blocking candidates/compact.
  const host=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),{defineTool}=await seam('dsh-tools');
  const registered=[];const oldGet=x.agent.ctx.get;
  x.agent.ctx.get=n=>n==='sessions'?ctx.get('sessions'):oldGet(n);
  host.installHostTools({effect(){},get:n=>n==='agentPresets'?{serviceFor:()=>ctx.compaction}:x.agent.ctx.get(n),tools:{register:t=>registered.push(t)}},()=>{throw Error('no engine RPC')},defineTool,{needsSync:()=>true,sync:async()=>{throw Error('收到过期的工程快照，请重新同步')}});
  const tool=registered.find(t=>t.name==='forge_context');
  const candRes=JSON.parse(await tool.execute({action:'candidates'},{agent:x.agent}));
  assert.equal(candRes.taskSync.state,'unavailable');assert.match(candRes.taskSync.reason,/过期的工程快照/);assert(candRes.candidates.length>0);
  const compRes=JSON.parse(await tool.execute({action:'compact',...params(candRes.candidates[0],'degraded-sync-compact')},{agent:x.agent}));
  assert.equal(compRes.receipt.status,'committed');assert.equal(compRes.taskSync.state,'unavailable');
 });
};
