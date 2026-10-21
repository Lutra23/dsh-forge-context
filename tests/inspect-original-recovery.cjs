// Explicit read-only diagnostic: never registers persistence or replays a compact.
process.env.DSH_ASAR_DSH='D:/DSH/DSH Desktop/resources/app';
const {readSessionLog}=require('../scripts/lib/session-log.cjs');
const {pathToFileURL}=require('node:url'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
(async()=>{
 const file=process.argv[2],seqs=process.argv.slice(3).map(Number);if(!file||!seqs.length||seqs.some(n=>!Number.isSafeInteger(n)))throw Error('usage: inspect-original-recovery.cjs <session-log> <seq> ...');
 const decoded=await readSessionLog(file);if(!decoded.decode.ok)throw Error(decoded.decode.error);
 const base=process.env.DSH_ASAR_DSH+'/node_modules/@deepseek-ai/',seam=n=>import(pathToFileURL(base+n+'/lib/index.js'));
 const boot=await seam('dsh-app-boot'),{Context}=await seam('cordis'),{ModuleLoader}=await seam('cordis-plugin-loader'),{Session}=await seam('dsh-session');
 const root=new Context();
 try{
  const dir=path.join(os.homedir(),'.dsh/profiles/desktop'),anchor=base+'dsh/package.json',profile=boot.loadProfileDirectory('dsh',dir,anchor);
  new boot.PluginPackages(root,{resolution:await boot.createRuntimeResolution({installAnchor:anchor,profile})});
  const mod=await ModuleLoader.fromInternal().import('@dsh-external/dsh-forge-context',pathToFileURL(dir+'/').href,{});
  const session=new Session(decoded.decode.headerId,decoded.events,decoded.header,decoded.isSeeded?decoded.inheritedEventCount:undefined),index=mod.buildBlockIndex(session);
  const results=seqs.map(seq=>{const block=index.bySeq.get(seq);if(!block)return {seq,readable:false,type:session.eventAt(seq)?.type};
   const result=mod.readAll(index,seq);return {seq,readable:true,onSurface:block.onSurface,shadowedBy:block.shadowedBy,chars:block.text.length,pages:result.pages,exhausted:result.exhausted,exactTextMatch:result.text===block.text,sha256:crypto.createHash('sha256').update(result.text).digest('hex')};});
  console.log(JSON.stringify({decode:decoded.decode,results,productionSessionWrites:0,modelRequests:0},null,2));
 }finally{await root.fiber.dispose();}
})().catch(e=>{console.error(e.message);process.exitCode=1});
