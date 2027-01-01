import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,realpath,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
test('official profile resolution maps the legacy package link to V2 without a private kernel',async()=>{
 const kernel=process.env.DSH_KERNEL_ROOT,anchor=join(kernel,'package.json');
 const {createRuntimeResolution,loadProfileDirectory}=await import(pathToFileURL(join(kernel,'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')));
 const home=await mkdtemp(join(tmpdir(),'v2-resolution-')),profile=join(home,'profiles','desktop'),pkg='@dsh-external/dsh-forge-context',v2=dirname(fileURLToPath(import.meta.url));
 try{
 const link=join(profile,'node_modules',pkg);await mkdir(dirname(link),{recursive:true});await symlink(v2,link,'junction');
 const bundle='@fixture/forge',consumer=join(profile,'node_modules',bundle);await mkdir(consumer,{recursive:true});await writeFile(join(consumer,'cordis.patch.yml'),'[]\n');
 await writeFile(join(consumer,'package.json'),JSON.stringify({name:bundle,version:'1.0.0',type:'module',dependencies:{[pkg]:'link:'+v2},dsh:{bundle:{patch:'cordis.patch.yml'}}}));
 await writeFile(join(profile,'package.json'),JSON.stringify({name:'isolated-profile',private:true,type:'module',dependencies:{[bundle]:'1.0.0',[pkg]:'link:'+v2},dsh:{profile:{bundles:[bundle]}}}));
 const table=await createRuntimeResolution({installAnchor:anchor,home,profile:loadProfileDirectory('dsh',profile,anchor)});
 const item=table.entries.find(e=>e.name===pkg);assert.ok(item);assert.equal(item.scope,'profile');assert.equal(await realpath(item.packageDir),await realpath(v2));
 for(const name of ['@deepseek-ai/dsh-compaction-basic','@deepseek-ai/dsh-llm'])assert.equal(table.entries.find(e=>e.name===name)?.scope,'installation');
 // Resolve from an actual module in the throwaway profile, without overriding Node resolution.
 const probe=join(profile,'resolve.mjs');await writeFile(probe,`export default import.meta.resolve(${JSON.stringify(pkg)})`);
 assert.equal(await realpath(fileURLToPath((await import(pathToFileURL(probe))).default)),await realpath(join(v2,'plugin.mjs')));
 const seam=n=>import(pathToFileURL(join(kernel,'node_modules/@deepseek-ai',n,'lib/index.js')));
 const {Context}=await seam('cordis'),{ModuleLoader}=await seam('cordis-plugin-loader'),{PluginPackages}=await seam('dsh-app-boot');
 const root=new Context(),ctx=new Context();try{
 new PluginPackages(root,{resolution:table});const mod=await ModuleLoader.fromInternal().import(pkg,pathToFileURL(profile+'/').href,{});
 const {SessionStore}=await seam('dsh-session-store'),{SessionProjectionRegistry}=await seam('dsh-session-projection'),{TokenMeter}=await seam('dsh-token-meter'),llm=await seam('dsh-llm');
 const {SessionDataService,ArraySessionData}=await seam('dsh-session-data');const {checkSessionLog}=await seam('dsh-session');
 class TestSessionData extends SessionDataService {
  async createData(header,options){return new ArraySessionData(checkSessionLog(header.id,header,options.seed,options.inheritedEventCount,'create'),this);}
  async open(){throw new Error('not used');}
 }
 let calls=0;
 if(!ctx.get('llm'))ctx.provide('llm');
 ctx.set('llm',{async *stream(o){calls++;assert.equal(o.purpose,'compaction');yield {type:'text-delta',index:0,text:'native V2 checkpoint'};yield {type:'finish',reason:{kind:'stop'}};}});
 for(const plugin of [TestSessionData,SessionStore,SessionProjectionRegistry,TokenMeter,mod.default])await ctx.plugin(plugin);
 await new Promise(r=>setTimeout(r,20));
 ctx.on('session/flush',()=>{});
 const createSession=async(id)=>{const data=await ctx.sessionData.create(id);const session=ctx.sessions.prepare(data,{mode:'create'});ctx.sessions.enter(session);ctx.sessions.announce(session);return session;};
 // Exercise the production pressure hook with a real SessionStore, engine and ledger. Only the clock/route meter and idle reservation are controlled.
 const {installContextRuntime}=await import('../dsh-project-forge-rust/lib/context-runtime.js');
 const panel=(await import('../dsh-project-forge-rust/lib/context-panel.cjs')).default,oldLoad=panel.loadPluginModule;
 const hooks=new Map(),warnings=[],idle=Promise.withResolvers(),settled=Promise.withResolvers();let windows=0;
 const pressureSession=await createSession('pressure-hook'),history='archived log '.repeat(5000);
 const addPressure=(kind,text)=>pressureSession.append('user/message',llm.createUserMessage({source:{kind},content:[{type:'text',text}]}),{surfaceOp:'append'}).seq;
 const archived=addPressure('runtime-context',history);addPressure('user','keep latest request');for(let n=0;n<9;n++)addPressure('runtime-context','tail');
 const header=pressureSession.requestHeader;pressureSession.requestHeader=()=>({config:{provider:'fixture',model:'offline',maxTokens:1000}});
 const env={effect(){},on:(k,v)=>hooks.set(k,v),logger:{warn:x=>{warnings.push(x);settled.reject(Error(x))}},get:k=>k==='compaction'?ctx.compaction:k==='sessions'?ctx.sessions:k==='tokenMeter'?{measure:()=>({totalTokens:500000})}:k==='llm'?{resolveModelInfo:async()=>({context:{contextWindow:1000000}})}:undefined};
 const bridge={},agent={ctx:env,session:pressureSession,whenIdle:()=>idle.promise,runMaintenance:async fn=>{windows++;try{await fn(new AbortController().signal);settled.resolve()}catch(e){settled.reject(e)}}};
 const began=Promise.withResolvers();let modelCalls=0;
 const modelDeps={t2Options:{...mod.readT2DraftOptions('absent'),enabled:true,provider:'fixture',model:'offline'},noteRuntime:{async *stream(){modelCalls++;began.resolve();yield {text:'预热结果已复用'};}}};
 const adapters=(await import('../dsh-project-forge-rust/lib/host-tools.cjs')).default,oldRuntime=adapters.noteRuntimeOf;
 try{adapters.noteRuntimeOf=async()=>modelDeps.noteRuntime;panel.loadPluginModule=async()=>({...mod,prewarmHostCandidate:(s,p,d,sig)=>mod.prewarmHostCandidate(s,p,{...d,t2Options:modelDeps.t2Options},sig),compactWithSummary:(d,s,p,sig)=>mod.compactWithSummary({...d,t2Options:modelDeps.t2Options},s,p,sig)});installContextRuntime(env,null,bridge);const decision={kind:'enter',messages:[]},seq=pressureSession.seq;
 const stepOut=await hooks.get('agent/pre-step')({agent,signal:new AbortController().signal},async()=>decision);assert.equal(stepOut.kind,'enter');assert.ok(stepOut.messages.some(m=>m.source?.kind==='forge-context-notice'));assert.equal(windows,0);assert.equal(pressureSession.seq,seq);
 await began.promise;assert.equal(windows,0);assert.equal(pressureSession.seq,seq);idle.resolve();await settled.promise;assert.equal(modelCalls,1);assert.match(JSON.stringify(pressureSession.deriveMessages()),/预热结果已复用/);assert.deepEqual(warnings,[]);assert.equal(windows,1);assert.ok(!pressureSession.surface.nodes.includes(archived));assert.equal(pressureSession.eventAt(archived).data.content[0].text,history);assert.ok(pressureSession.snapshotEvents().some(e=>e.type==='compaction/end'));assert.match(JSON.stringify(pressureSession.deriveMessages()),/物理终态印章/);
 }finally{adapters.noteRuntimeOf=oldRuntime;panel.loadPluginModule=oldLoad;pressureSession.requestHeader=header;hooks.get('agent/disposed')({agent});}
 const s=await createSession('profile-native');s.append('turn/start',{turn:1});s.append('step/start',{turn:1,step:1});
 s.append('user/message',llm.createUserMessage({source:{kind:'user'},content:[{type:'text',text:'keep recent constraints'}]}),{surfaceOp:'append'});
 for(let i=0;i<18;i++)s.append('assistant/message',{turn:1,step:1,message:{...llm.createAssistantMessage({content:[{type:'text',text:'history '.repeat(600)}]}),source:{kind:'model',provider:'test',model:'offline'}},stream:[],usage:{inputTokens:1,outputTokens:1,totalTokens:2,cacheReadTokens:0}},{surfaceOp:'append'});
 s.append('step/end',{turn:1,step:1});s.append('turn/end',{turn:1,reason:{kind:'completed'}});

 const result=await ctx.compaction.compactNow({session:s,options:{provider:'offline',model:'mock'},runMaintenance:fn=>fn(new AbortController().signal)},new AbortController().signal,'native-fixture');assert.ok(result);assert.equal(calls,1);assert.match(JSON.stringify(s.deriveMessages()),/native V2 checkpoint/);assert.equal(mod.getSharedPanelService().automaticOf(s.id).view().phase,'idle');
 await writeFile(join(home,'recovery.json'),JSON.stringify({header:s.header,id:s.id,events:s.snapshotEvents(),surface:s.surface.nodes,original:result.shadowedSeqs.find(seq=>s.eventAt(seq)?.type==='assistant/message')}));
 }finally{await ctx.fiber.dispose();await root.fiber.dispose();}
 // Re-resolve in a cold host process: ESM and the plugin loader cache identities for their lifetime.
 const {unlink,lstat}=await import('node:fs/promises');const v1=join(dirname(v2),'dsh-forge-context');
 assert.ok((await lstat(link)).isSymbolicLink());assert.equal(await realpath(link),await realpath(v2));await unlink(link);await symlink(v1,link,'junction');
 const cold=join(profile,'rollback.mjs');await writeFile(cold,`import assert from 'node:assert/strict';import {realpath} from 'node:fs/promises';import {fileURLToPath} from 'node:url';import {createRuntimeResolution,loadProfileDirectory} from ${JSON.stringify(pathToFileURL(join(kernel,'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')).href)};const pkg=${JSON.stringify(pkg)},anchor=${JSON.stringify(anchor)},profile=${JSON.stringify(profile)};const t=await createRuntimeResolution({installAnchor:anchor,home:${JSON.stringify(home)},profile:loadProfileDirectory('dsh',profile,anchor)});assert.equal(await realpath(t.entries.find(e=>e.name===pkg).packageDir),await realpath(${JSON.stringify(v1)}));assert.equal(await realpath(fileURLToPath(import.meta.resolve(pkg))),await realpath(${JSON.stringify(join(v1,'dist/index.js'))}));`);
 const {appendFile}=await import('node:fs/promises');await appendFile(cold,`\nconst seam=n=>import(new URL(n+'/lib/index.js',${JSON.stringify(pathToFileURL(join(kernel,'node_modules/@deepseek-ai')+'/').href)}));const {Context}=await seam('cordis'),{PluginPackages}=await seam('dsh-app-boot'),{ModuleLoader}=await seam('cordis-plugin-loader'),{Session}=await seam('dsh-session-store');const root=new Context();try{new PluginPackages(root,{resolution:t});const old=await ModuleLoader.fromInternal().import(pkg,new URL('./',import.meta.url).href,{});const data=JSON.parse(await (await import('node:fs/promises')).readFile(${JSON.stringify(join(home,'recovery.json'))},'utf8'));const sd={header:data.header,inheritedEventCount:0,get seq(){return data.events.length},get isEmpty(){return false},eventAt(i){return data.events[i]},snapshotEvents(a=0,b=data.events.length){return data.events.slice(a,b)},readEvents(a=0,b=data.events.length){return Promise.resolve(data.events.slice(a,b))},getState(){return undefined},getStates(){return {asOfSeq:data.events.length-1,states:{},meta:{}}},fork(){return Promise.reject(new Error('no fork'))},append(e){data.events.push(...e)},flush(){return Promise.resolve()},close(){return Promise.resolve()},readonlyView(){return sd}};const restored=Session.fromData(sd,{mode:'restore'});assert.deepEqual(restored.surface.nodes,data.surface);assert.match(JSON.stringify(restored.deriveMessages()),/native V2 checkpoint/);const handle=old.getSharedPanelService().handle(restored);const row=handle.blocks().blocks.find(b=>b.seq===data.original);assert.ok(row);assert.match(JSON.stringify(handle.readBlockFull(row.blockId)),/history history/);}finally{await root.fiber.dispose();}`);
 const {spawnSync}=await import('node:child_process');const child=spawnSync(process.execPath,[cold],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',timeout:15000});assert.equal(child.status,0,child.error?.message??child.stderr);
 }finally{await rm(home,{recursive:true,force:true});}
});
