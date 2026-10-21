const assert=require('node:assert/strict'),path=require('node:path'),{pathToFileURL}=require('node:url');
module.exports=async function testScope(t,{seam,ctx,boot,profileDir,base,loader,parent,fixture,params}){
 await t.test('real Cordis preset scope overrides stale Forge header and commits through its own engine',async()=>{
  const {Loader,Group}=await seam('cordis-plugin-loader'),{AgentPresetRegistry}=await seam('dsh-agent-preset-registry'),{createScope}=await seam('dsh-scope');
  await ctx.plugin(Loader,{baseUrl:parent});
  // Match boot: Loader alone does not register the cordis:group builtin.
  ctx.get('loader').builtins.group=Group;
  await ctx.plugin(AgentPresetRegistry,{default:'cordis'});
  const profile=boot.loadProfileDirectory('dsh',profileDir,base+'dsh/package.json');
  const rows=boot.composeEntries([...profile.layers.map(l=>l.patches),profile.patches]);
  const unregister=[],scopes=[];
  try{
   const agents=[];
   for(const id of ['cordis','standard']){
    const group=structuredClone(rows.find(r=>r.config?.id===id).config.plugins.find(p=>p.id==='compaction'));
    // Mount the actual isolated engine row; unrelated tools need unrelated Host services.
    group.config=group.config.filter(p=>p.name==='@dsh-external/dsh-forge-context');
    unregister.push(await ctx.get('agentPresets').register({id,plugins:[group]}));
    const scope=createScope(ctx,{});scopes.push(scope);await ctx.get('agentPresets').mount(scope.ctx,id);
    agents.push({session:fixture(),ctx:scope.ctx});
   }
   const lookup=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/context-engine.cjs')).href,parent,{});
   const cordis=lookup.resolveContextEngine(ctx,agents[0]),standard=lookup.resolveContextEngine(ctx,agents[1]);
   assert.equal(agents[0].session.header.agentPreset,'forge');assert.equal(cordis.info.preset,'cordis');assert(cordis.info.configured);
   assert.notEqual(cordis.engine,standard.engine);assert.notEqual(cordis.engine,ctx.compaction,'must not fall back to the root engine');
   const {installHostTools}=await loader.import(pathToFileURL(path.resolve(__dirname,'../../dsh-project-forge/lib/host-tools.cjs')).href,parent,{}),{defineTool}=await seam('dsh-tools'),registered=[];
   installHostTools({get:n=>ctx.get(n),effect(){},tools:{register:d=>registered.push(d)}},()=>{throw Error('no Forge daemon needed')},defineTool,{needsSync:()=>false});
   const tool=registered.find(t=>t.name==='forge_context'),agent=agents[0];
   const status=JSON.parse(await tool.execute({action:'status'},{agent}));assert.equal(status.engine.preset,'cordis');assert.equal(status.engine.configured,true);
   const c=JSON.parse(await tool.execute({action:'candidates'},{agent})).candidates[0];
   const result=JSON.parse(await tool.execute({action:'compact',...params(c,'real-cordis-scope')},{agent}));
   assert.equal(result.receipt.status,'committed');assert.equal(result.receipt.durability,'confirmed');
  }finally{for(const s of scopes.reverse())await s.dispose();for(const dispose of unregister.reverse())await dispose();}
 });
};
