const assert=require('node:assert/strict'),fs=require('node:fs');
module.exports=async function checkPresets(boot,profileDir,base){
 const anchor=base+'dsh/package.json';
 const profile=boot.loadProfileDirectory('dsh',profileDir,anchor),warnings=[];
 const rows=boot.composeEntries([...profile.layers.map(l=>l.patches),profile.patches],m=>warnings.push(m));
 assert(!warnings.some(m=>/preset-/.test(m)),warnings.join('\n'));
 const walk=entries=>entries.flatMap(e=>[e,...(e.group&&Array.isArray(e.config)?walk(e.config):[])]);
 const presets=walk(rows).filter(r=>!r.disabled&&r.name==='@deepseek-ai/dsh-agent-preset');
 assert(presets.length>0);
 for(const row of presets){
  const id=row.config.id;
  const plugins=walk(row.config.plugins),owners=plugins.filter(p=>!p.disabled&&p.name==='@dsh-external/dsh-forge-context');
  assert.equal(owners.length,1,id+' has exactly one guarded compaction owner');
  assert(!plugins.some(p=>!p.disabled&&['@deepseek-ai/dsh-compaction-basic','@deepseek-ai/dsh-compaction-tool-result-pruner'].includes(p.name)),id+' cannot run a competing compressor');
  const source=base+'dsh-web-app/presets/'+id+'.patch.yml';
  if(fs.existsSync(source)){
   const original=boot.composeEntries([boot.loadOverlayPatches('dsh',source)])[0];
   const cleaned=structuredClone(row.config);
   // 0.2.1: the stock minimal preset now ships its own `compaction` group, so the
  // old special case (deleting our appended context-maintenance block) can never
  // equal the original anymore. All four presets go through the same restore
  // path now: rename the owner back, un-disable the stock pruner.
   for(const p of walk(cleaned.plugins)){
    if(p.name==='@dsh-external/dsh-forge-context')p.name='@deepseek-ai/dsh-compaction-basic';
    if(p.name==='@deepseek-ai/dsh-compaction-tool-result-pruner')delete p.disabled;
   }
   assert.deepEqual(cleaned,original.config,id+' keeps every unrelated capability/config expression');
  }
 }
 return {presets:presets.map(r=>r.config.id),competingCompressors:0};
};
