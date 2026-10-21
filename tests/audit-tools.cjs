const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto'),{pathToFileURL}=require('node:url');
module.exports=async function(t,{mod,fixture,add,params,deps,ctx,loader,parent,seam}){
 const {installHostTools}=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),registered=[],{defineTool}=await seam('dsh-tools');
 const toolCtx={effect(){},get:n=>n==='agentPresets'?{serviceFor:()=>ctx.compaction}:ctx.get(n),tools:{register:d=>registered.push(d)}};
 installHostTools(toolCtx,()=>{throw Error('no daemon')},defineTool,{needsSync:()=>false});
 const tool=registered.find(t=>t.name==='forge_context');
 const call=async(s,a)=>JSON.parse(await tool.execute(a,{agent:{session:s,ctx:toolCtx}}));
 await t.test('model tool reads a shadowed original by seq or cursor; candidate search and Unicode offsets are exact',async()=>{
  const s=fixture(),original='İ'.repeat(200)+' needleX '+ '恢复🙂原文 '.repeat(2500),e=add(s,original);
  for(let i=0;i<18;i++)add(s,'Tail evidence '.repeat(200));
  const c=(await call(s,{action:'candidates'})).candidates[0];assert(c.sourceSeqs.includes(e.seq));
  const search=await call(s,{action:'search',query:'needleX',scope:'candidate',candidateId:c.candidateId});
  const hit=search.hits.find(h=>h.seq===e.seq);assert(hit);assert.equal(original.slice(hit.start,hit.end),'needleX');
  assert.equal(hit.preview.slice(hit.start-hit.previewStart,hit.end-hit.previewStart),'needleX');
  const atHit=await call(s,{action:'read',cursor:hit.cursor,maxTokens:50});assert(atHit.items[0].text.startsWith('needleX'));
  await call(s,{action:'compact',...params(c,'read-shadowed')});
  const after=await call(s,{action:'search',query:'needleX'});assert.equal(after.hits[0].onSurface,false);assert(after.hits[0].shadowedBy);
  let page=await call(s,{action:'read',seq:e.seq,maxTokens:100}),text='',pages=0;
  for(;;){assert(!page.invalid);text+=page.items.filter(i=>i.seq===e.seq).map(i=>i.text).join('');assert(++pages<1000);const cursor=page.header.nextCursor;if(!cursor||cursor.blockSeq!==e.seq)break;page=await call(s,{action:'read',cursor,maxTokens:100});}
  assert.equal(text,original);assert(pages>1);
  const full=mod.readAll(mod.buildBlockIndex(s),e.seq);assert.equal(full.text,original);assert.equal(full.exhausted,true);
  const listed=await call(s,{action:'blocks',limit:2});assert.equal(listed.blocks.length,2);assert.equal(listed.nextOffset,2);assert(Number.isInteger(listed.blocks[0].seq));
  assert(String(await tool.execute({action:'read',seq:e.seq,blockId:'b:0'},{agent:{session:s,ctx}})).includes('Error [INVALID_REQUEST]'));
 });
 await t.test('preview shares the commit gate, keeps history untouched, and refuses a now-stale candidate',async()=>{
  const s=fixture(),c=(await call(s,{action:'candidates'})).candidates[0],p=params(c,'preview-only'),seq=s.seq;
  const preview=await call(s,{action:'preview',...p});assert.equal(preview.mode,'preview');assert.equal(preview.writes,0);assert(preview.commitReady);
  assert.equal(s.seq,seq);assert.equal(preview.surface.afterCount,s.surface.nodes.length-c.sourceSeqs.length+1);
  // 0.0.8 semantics: a span with no substantive user message is
  // `not-applicable`, not `not-verified`; the latter is reserved for a span
  // where semantic retention was actually required but no user requirement
  // carried it. Update the legacy assertion to the current contract.
  assert.equal(preview.quality.semanticCompleteness,'not-applicable');assert.equal(preview.gain.tokenSource,'plugin-text-estimate');
  assert.deepEqual(preview.sourceSeqs,c.sourceSeqs);assert.equal(preview.gate.ok,true);assert.equal(preview.gate.code,'passed');
  assert.equal(preview.summaryPreview,undefined,'preview 不再回显序列化正文，否则每次预览都在烧上下文');
  assert.equal(preview.gate.summaryChars,preview.gate.summaryChars|0);assert(preview.gate.summaryChars>0);
  const noGain=await mod.previewCompaction(deps,s,{...p,operationId:'preview-large',summary:{summary:'X'.repeat(50000)}});assert.equal(noGain.commitReady,false);assert.equal(noGain.gate.ok,false);assert.equal(noGain.gate.code,'NO_GAIN');assert.equal(s.seq,seq);
  // Pin mutation after preview is not a reserved right to replace the old span.
  await assert.rejects(mod.compactWithSummary({...deps,pinnedSeqs:[c.sourceSeqs[0]]},s,p),{code:'PROTECTED_RANGE'});assert.equal(s.seq,seq);
  const result=await mod.compactWithSummary(deps,s,p);assert.equal(result.receipt.durability,'confirmed');
  const committedSeq=s.seq;await assert.rejects(mod.previewCompaction(deps,s,p),{code:'OPERATION_CONFLICT'});assert.equal(s.seq,committedSeq);
 });
 await t.test('host verifies evidence hashes inside its workspace, records freshness and does not trust submitted validity',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-context-evidence-')),workspace=path.join(dir,'workspace');fs.mkdirSync(workspace);
  t.after(()=>{const checked=fs.realpathSync(dir);assert(checked.startsWith(fs.realpathSync(os.tmpdir())+path.sep));const link=path.join(workspace,'escape');if(fs.existsSync(link)){assert(fs.lstatSync(link).isSymbolicLink());fs.unlinkSync(link);}fs.rmSync(checked,{recursive:true,force:true});});
  fs.writeFileSync(path.join(workspace,'ok.txt'),'verified bytes');fs.writeFileSync(path.join(dir,'outside.txt'),'outside');
  fs.symlinkSync(dir,path.join(workspace,'escape'),'junction');
  const hash=crypto.createHash('sha256').update('verified bytes').digest('hex');
  const s=fixture(),c=mod.listCandidates(s).candidates[0],p=params(c,'evidence-preview');
  p.summary.evidenceRefs=[{path:'ok.txt',contentHash:hash,validity:'current'},{path:'ok.txt',contentHash:'0'.repeat(64),validity:'current'},{path:'missing.txt',contentHash:hash,validity:'current'},{path:'../outside.txt',contentHash:hash,validity:'current'},{path:'ok.txt',validity:'current'},{path:'escape/outside.txt',contentHash:hash,validity:'current'}];
  const seq=s.seq,r=await mod.previewCompaction({...deps,evidenceRoot:workspace},s,p);
  assert.deepEqual(r.evidenceRefs.map(e=>e.validity),['current','expired','unreadable','declared','declared','declared']);assert.equal(s.seq,seq);
  assert.equal(r.evidenceRefs[0].verification.actualHash,hash);assert.equal(r.evidenceRefs[0].verification.size,14);assert.equal(p.summary.evidenceRefs[0].validity,'current');
  fs.writeFileSync(path.join(workspace,'ok.txt'),'modified');
  const changed=await mod.compactWithSummary({...deps,evidenceRoot:workspace},s,p);assert.equal(changed.summaryBlock.evidenceRefs[0].validity,'expired');
  assert.equal(changed.receipt.durability,'confirmed');
 });
 await t.test('user-message retention requires user provenance, while status explains idle thresholds and gives only an advisory candidate',async()=>{
  const context={sourceSeqs:[2],sourceHash:'x',sourceRefs:[],parentBlockIds:[],spanContainsUserInput:true,spanHalted:false,hostTaskRefs:[]};
  assert(mod.reviewSummary({summary:'short',requirements:[{origin:'project',text:'Not a user requirement'}]},context).refusals.some(r=>r.field==='requirements'));
  assert.equal(mod.reviewSummary({summary:'short',requirements:[{origin:'user',text:'Actual user requirement',sourceRefs:[2]}]},context).refusals.length,0);
  const s=fixture(),service=mod.createPanelService();service.setPressure(s,mod.readPressure({requestTokens:227755,windowTokens:1000000,outputReserveTokens:0,source:'test',routeKey:'test'}));
  const st=service.handle(s).status();assert.equal(st.automatic.phase,'idle');assert.equal(st.recommendation.eligibleAtNextSafeStep,false);assert(st.recommendation.reason.includes('350000'));assert(st.recommendation.advisoryOnly);assert(st.recommendation.candidate);assert(st.recommendation.candidate.summaryTargetTokens<=8192);
 });
 await t.test('maintenance evidence tool computes scoped hashes without shell or log writes; commit rechecks modified files',async()=>{
  const s=fixture(),root=s.header.cwd;
  assert.equal(fs.realpathSync(root),fs.realpathSync(__dirname));
  const dir=fs.mkdtempSync(path.join(root,'fingerprint-test-')),file=path.join(dir,'artifact.txt');
  t.after(()=>{const resolved=fs.realpathSync(dir);assert(resolved.startsWith(fs.realpathSync(root)+path.sep));fs.rmSync(resolved,{recursive:true,force:true});});
  fs.writeFileSync(file,'retained evidence');const expected=crypto.createHash('sha256').update('retained evidence').digest('hex'),seq=s.seq;
  const result=await call(s,{action:'evidence',paths:[file,'../package.json',path.join(dir,'missing.txt')]});
  assert.equal(s.seq,seq);assert.equal(result.writes,0);assert.equal(result.evidenceRefs[0].contentHash,expected);assert.equal(result.evidenceRefs[0].validity,'current');assert.equal(result.evidenceRefs[0].verification.size,17);
  assert.equal(result.evidenceRefs[1].validity,'declared');assert.equal(result.evidenceRefs[1].contentHash,undefined);assert.equal(result.evidenceRefs[2].validity,'unreadable');
  assert(String(await tool.execute({action:'evidence',paths:[]},{agent:{session:s,ctx:toolCtx}})).includes('Error [INVALID_REQUEST]'));
  assert.throws(()=>mod.fingerprintEvidence(Array(65).fill(file),root),{code:'INVALID_REQUEST'});
  const abort=new AbortController();abort.abort();assert.throws(()=>mod.fingerprintEvidence([file],root,abort.signal));
  const c=mod.listCandidates(s).candidates[0],p=params(c,'fingerprint-then-change');p.summary.evidenceRefs=[result.evidenceRefs[0]];
  fs.writeFileSync(file,'modified after fingerprint');const compact=await mod.compactWithSummary({...deps,evidenceRoot:root},s,p);assert.equal(compact.summaryBlock.evidenceRefs[0].validity,'expired');
 });
 await t.test('candidate with active and completed stages is ongoing, never mislabeled stale or closed',()=>{
  const s=fixture();
  s.append('todo/write',{todos:[{content:'#1 Closed',status:'completed'},{content:'#2 Active',status:'in_progress'}],forge:true,
   forgeTasks:[{id:101,seq:1,status:'done'},{id:102,seq:2,status:'doing'}],forgeEvent:{type:'forge/task-boundary',data:{projectId:'p',taskId:101,activationId:'a',revision:1,bound:true,bindingRevision:1}}});
  for(let i=0;i<3;i++)add(s,'Finished evidence '.repeat(300));
  s.append('todo/write',{todos:[{content:'#1 Closed',status:'completed'},{content:'#2 Active',status:'in_progress'}],forge:true,
   forgeTasks:[{id:101,seq:1,status:'done'},{id:102,seq:2,status:'doing'}],forgeEvent:{type:'forge/task-boundary',data:{projectId:'p',taskId:102,activationId:'b',revision:2,bound:true,bindingRevision:1}}});
  for(let i=0;i<20;i++)add(s,'Active evidence '.repeat(300));
  const candidate=mod.listCandidates(s).candidates.find(c=>c.stageRefs.some(r=>r.taskId===102));assert(candidate);assert.equal(candidate.classification,'ongoing-stage');assert(candidate.stageRefs.some(r=>r.status==='doing'));
 });
};
