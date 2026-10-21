'use strict';
const assert=require('node:assert/strict'),path=require('node:path'),{pathToFileURL}=require('node:url');
module.exports=async(t,{mod,fixture,add,params,deps,ctx,loader,parent,seam})=>{
 const fragmented=()=>{
  const s=fixture();for(let i=0;i<25;i++)add(s,'Historical build evidence '.repeat(200));
  const service=mod.createPanelService(),h=service.handle(s),nodes=[...s.surface.nodes];
  // WP9 joins two runs that are separated by exactly ONE protected node, which is
  // the whole point of the merger: a single pinned boundary in the middle of a
  // boring stretch is not worth a second transaction. This fixture needs three
  // genuinely separate candidates, so each boundary is TWO adjacent pins — the
  // gap is then 3 and the merge condition (`gap !== 2`) keeps them apart.
  for(const at of [10,22]){h.pin(nodes[at],'Keep fixed boundary');h.pin(nodes[at+1],'Keep fixed boundary');}
  const cs=h.candidates().candidates;
  const inv=h.candidates().inventory;
  const spanOf=(c)=>`${c.sourceSeqs[0]}..${c.sourceSeqs[c.sourceSeqs.length-1]}(${c.sourceSeqs.length})`;
  assert.equal(cs.length,3,`expected 3 split, got ${cs.length}: total=${inv.totalCandidates} spans=${JSON.stringify(cs.map(spanOf))} pins=${JSON.stringify(service.pinnedSeqsOf(s.id))}`);
  return {s,service,h,cs,d:{...deps,pinnedSeqsNow:()=>service.pinnedSeqsOf(s.id)},requests:cs.map((c,i)=>params(c,'batch-'+s.id+'-'+i))};
 };
 await t.test('one batch commits disjoint ranges; survives reload with short params and idempotent replay',async()=>{
  const x=fragmented(),protectedSeqs=x.service.pinnedSeqsOf(x.s.id);
  const r=await mod.compactBatchWithSummaries(x.d,x.s,x.requests);
  assert.equal(r.failure,null,JSON.stringify(r));assert.equal(r.outcomes.length,3);assert.equal(r.remainingOperationIds.length,0);
  for(const result of r.outcomes){assert.equal(result.receipt.durability,'confirmed');const view=mod.compactOutcomeView(result);assert(!('summaryBlock'in view));assert(!('shadowedSeqs'in view.receipt));assert(view.summaryBlockId);}
  for(const seq of protectedSeqs)assert(x.s.surface.nodes.includes(seq));
  const {Session}=await seam('dsh-session'),restored=new Session(x.s.id,JSON.parse(JSON.stringify(x.s.snapshotEvents())),x.s.header);
  const seq=restored.seq,requests=x.requests.map(p=>mod.resolveCompactParams(restored,{operationId:p.operationId,candidateId:p.candidateId,summary:p.summary}));
  // resolveCompactParams makes the default explicit; the original request
  // omitted it. Compare against the normalized shape, not the pre-default.
  assert.deepEqual(requests,x.requests.map(p=>({...p,autoDraft:false})));
  const replay=await mod.compactBatchWithSummaries({...deps,sessions:{flush:async()=>true}},restored,requests);
  assert.equal(replay.outcomes.length,3);assert.equal(restored.seq,seq);
  assert(mod.readCompressionReceipt(restored,requests[0].operationId).metadata.summaryBlock);
 });
 await t.test('R3-2: preflight commits the good items and names only the bad ones',async()=>{
  const x=fragmented(),seq=x.s.seq;
  const bad=structuredClone(x.requests);bad[1].summary.requirements=[{origin:'user',text:'Bad ref',sourceRefs:[999999]}];
  const r=await mod.compactBatchWithSummaries(x.d,x.s,bad);
  assert.equal(r.partial,true);
  assert.equal(r.outcomes.length,2,'the two good items committed in the same call');
  assert.equal(r.outcomes[0].receipt.operationId,x.requests[0].operationId);
  assert.equal(r.outcomes[1].receipt.operationId,x.requests[2].operationId);
  assert.deepEqual(r.rejected.map(e=>e.index),[1]);
  assert.match(r.rejected[0].message,/999999/);
  assert.deepEqual(r.remainingOperationIds,[x.requests[1].operationId],'only the unfixed item remains');
  assert.notEqual(x.s.seq,seq,'the good items really wrote');
  const y=fragmented(),seq2=y.s.seq;
  await assert.rejects(mod.compactBatchWithSummaries(y.d,y.s,[y.requests[0],{...y.requests[0],operationId:'overlap'}]),/不得重叠/);assert.equal(y.s.seq,seq2,'an invalid batch shape still writes nothing');
 });
 await t.test('user change or cancellation between batch items stops after the confirmed receipt',async()=>{
  for(const mode of ['user','cancel']){
   const x=fragmented(),abort=new AbortController();
   const r=await mod.compactBatchWithSummaries(x.d,x.s,x.requests,abort.signal,async()=>{
    if(mode==='cancel')abort.abort();else x.s.append('user/message',{id:'new-user',role:'user',source:{kind:'user'},content:[{type:'text',text:'new task'}]},{surfaceOp:'append'});
    return true;
   });
   assert.equal(r.outcomes.length,1);assert.equal(r.remainingOperationIds.length,2);assert.equal(r.failure.code,mode==='cancel'?'CANCELLED':'STALE_SNAPSHOT');
  }
 });
 await t.test('live pin changes and uncertain durability stop remaining batch writes',async()=>{
  const x=fragmented();const r=await mod.compactBatchWithSummaries(x.d,x.s,x.requests,undefined,async()=>{x.h.pin(x.requests[1].sourceSeqs[0],'new pin');return true;});
  assert.equal(r.outcomes.length,1);assert.equal(r.failure.code,'PROTECTED_RANGE');
  const y=fragmented(),u=await mod.compactBatchWithSummaries({...y.d,sessions:{flush:async()=>false}},y.s,y.requests);
  assert.equal(u.outcomes.length,1);assert.equal(u.outcomes[0].receipt.durability,'unconfirmed');assert.equal(u.remainingOperationIds.length,2);
 });
 await t.test('budget report includes all candidates and distinguishes protected text from request estimates',()=>{
  const x=fragmented();x.service.setPressure(x.s,mod.readPressure({requestTokens:320000,windowTokens:1000000,source:'mock',routeKey:'m'}));
  const v=x.h.status().budgetAnalysis;
  assert.equal(v.totalCandidates,3);assert(v.protectedTokens>0);assert(v.compressibleTokens>0);assert.equal(v.feasibility,'estimate-only');
  assert.equal(v.estimatedRequestAfterBatch,320000-v.estimatedBatchSavingTokens);
  assert.equal(x.h.candidates(1).inventory.totalCandidates,3);
 });
 await t.test('host batch schema, compact receipts and target stop work in one tool call',async()=>{
  const x=fragmented(),service=mod.getSharedPanelService(),registered=[];
  // Use the shared service for production pins, while retaining this fixture's split candidates.
  const h=service.handle(x.s);const cs=h.candidates().candidates;
  const route={provider:'mock',model:'large',maxTokens:0};x.s.requestHeader=()=>({config:route});
  const ac={get:n=>n==='compaction'?ctx.compaction:n==='sessions'?ctx.sessions:n==='tokenMeter'?{measure:()=>({totalTokens:x.s.snapshotEvents().some(e=>e.type==='compaction/end')?140000:320000})}:n==='llm'?{resolveModelInfo:async()=>({context:{contextWindow:1000000}})}:undefined};
  const agent={session:x.s,ctx:ac};service.setPressure(x.s,mod.readPressure({requestTokens:320000,windowTokens:1000000,source:'mock',routeKey:JSON.stringify(route)}));service.automaticOf(x.s.id).start();
  const host=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),{defineTool}=await seam('dsh-tools');
  host.installHostTools({get:n=>ac.get(n),effect(){},tools:{register:t=>registered.push(t)}},()=>{throw Error('no daemon')},defineTool,{needsSync:()=>false});
  const tool=registered.find(t=>t.name==='forge_context');assert(tool.parameters.properties.items);
  const r=JSON.parse(await tool.execute({action:'compact_batch',operationId:'host-cost-batch',items:cs.map(c=>({candidateId:c.candidateId,summary:{summary:'Preserved historical findings.'}}))},{agent}));
  assert.equal(r.outcomes.length,1,JSON.stringify(r));assert.equal(r.remainingOperationIds.length,2);assert.equal(r.automatic.phase,'idle','a direct batch call is not a maintenance cycle; the counter scope says so');
  assert.equal(r.hostMeasurement.measuredRequestReductionTokens,180000);assert(!r.outcomes[0].summaryBlock);
 });
 await t.test('successful sole compact exchange becomes a short receipt; source is recoverable and mixed calls stay',async()=>{
  for(const mixed of [false,true]){
   const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'cleanup-'+s.id),r=await mod.compactWithSummary(deps,s,p);
   const callId='compact-'+s.id,blocks=[{type:'tool-call',id:callId,name:'forge_context',arguments:{action:'compact',...p}}];
   if(mixed)blocks.push({type:'tool-call',id:'other',name:'read',arguments:{}});
   const a=add(s,'',blocks),call=s.append('tool/call',{turn:1,step:1,name:'forge_context',callId,arguments:{action:'compact'}});
   const text=JSON.stringify(mod.compactOutcomeView(r));
   const result=s.append('tool/result',{turn:1,step:1,message:{role:'tool',id:'r',isError:false,toolCallId:callId,source:{kind:'tool',callId},content:[{type:'text',text}]}},{surfaceOp:'append',sourceEventSeqs:[call.seq]});
   mod.queueCompressionCleanup(s,callId);
   assert.equal(mod.cleanupCompressionExchange(s,callId,result.seq),!mixed);
   assert.equal(s.surface.nodes.includes(a.seq),mixed);assert.equal(s.surface.nodes.includes(result.seq),mixed);
   assert(mod.buildBlockIndex(s).bySeq.get(result.seq).text.includes(p.operationId));
   assert.equal(mod.cleanupCompressionExchange(s,callId,result.seq),false);
  }
 });
 await t.test('stock manual summarizer streams through the mock provider, commits and retains the real Agent receiver',async()=>{
  const previous=ctx.get('llm');let calls=0;
  if(previous===undefined)ctx.provide('llm');
  ctx.set('llm',{async *stream(options){
   calls++;assert.equal(options.purpose,'compaction');assert.equal(options.provider,'offline');
   assert(options.messages.length>1);assert(!options.signal.aborted);
   yield {type:'text-delta',index:0,text:'Verified native summary of synthetic history.'};
   yield {type:'finish',reason:{kind:'stop'}};
  }});
  try{
   const s=fixture();s.append('turn/end',{turn:1,reason:{kind:'completed'}});
   class Agent {
    #reserved=false;
    constructor(){this.session=s;this.options={provider:'offline',model:'mock'};}
    get reserved(){return this.#reserved;}
    async runMaintenance(fn){assert(!this.#reserved);this.#reserved=true;try{return await fn(new AbortController().signal);}finally{this.#reserved=false;}}
   }
   const agent=new Agent(),result=await ctx.compaction.compactNow(agent,new AbortController().signal,'stock-offline');
   assert(result);assert.equal(calls,1);assert.equal(agent.reserved,false);
   assert(s.snapshotEvents().some(e=>e.type==='compaction/end'));
   assert(JSON.stringify(s.deriveMessages()).includes('Verified native summary'));
  }finally{ctx.set('llm',previous);}
 });
 await t.test('native manual compact delegates once under idle reservation; busy and cancelled calls do not summarize',async()=>{
  const Base=Object.getPrototypeOf(mod.default.prototype),original=Base.summarize;let calls=0;
  Base.summarize=async()=>{calls++;return {summary:[{type:'text',text:'Native manual checkpoint.'}],provider:'mock',model:'mock',maxTokens:100,usage:{},rawOutput:'offline'};};
  try{
   const s=fixture();s.append('turn/end',{turn:1,reason:{kind:'completed'}});
   let reserved=false;
   const agent={session:s,options:{},runMaintenance:async fn=>{assert(!reserved);reserved=true;try{return await fn(new AbortController().signal);}finally{reserved=false;}}};
   const result=await ctx.compaction.compactNow(agent,new AbortController().signal,'manual-test');assert(result);assert.equal(calls,1);assert(!reserved);
   assert.equal(mod.getSharedPanelService().automaticOf(s.id).view().phase,'idle');
   await assert.rejects(ctx.compaction.summarize({},agent),{code:'ENGINE_UNAVAILABLE'});
   await assert.rejects(ctx.compaction.compactNow({...agent,runMaintenance(){throw Error('busy')}},new AbortController().signal),/idle agent/);assert.equal(calls,1);
   const aborted=new AbortController();aborted.abort();await assert.rejects(ctx.compaction.compactNow(agent,aborted.signal));assert.equal(calls,1);
  }finally{Base.summarize=original;}
 });
};
