'use strict';
// Refresh docs/reliability-build.json after a validated change set.
// Keeps the manifest's existing file lists (no auto-adding), recomputes every
// sha256, dist hash, install paths, and the kernel version (reads the version
// out of an ASAR install via the desktop exe in ELECTRON_RUN_AS_NODE mode,
// same trick verify-deployment.cjs uses).
// Usage: node scripts/refresh-manifest.cjs [--root D:/DSH-NEXT/DSH NEXT/resources/app.asar] [--exe path]
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),os=require('node:os');
const root=path.resolve(__dirname,'..'),forge=path.resolve(root,'../dsh-project-forge');
const profile=process.env.DSH_PROFILE_DIR||path.join(os.homedir(),'.dsh/profiles/desktop');
const args=process.argv.slice(2);
const opt=(k)=>{const i=args.indexOf('--'+k);return i>=0?args[i+1]:null;};
const desktopRoot=opt('root')||'D:/DSH-NEXT/DSH NEXT/resources/app.asar';
const desktopExe=opt('exe')||'D:/DSH-NEXT/DSH NEXT/DSH NEXT.exe';
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const manifestPath=path.join(root,'docs/reliability-build.json');
const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
let missing=[];
for(const [base,key] of [[root,'sourceFiles'],[forge,'forgeFiles']]){
  const files=manifest[key]||{}; const out={};
  for(const file of Object.keys(files)){
    const p=path.join(base,file);
    if(!fs.existsSync(p)){missing.push(`${key}: ${file}`);continue;}
    out[file]=hash(p);
  }
  manifest[key]=out;
}
{
  const base=path.join(profile,'node_modules/@zoria-lind/dsh-token-optimizer');
  const files=manifest.optimizerFiles||{}; const out={};
  for(const file of Object.keys(files)){
    const p=path.join(base,file);
    if(!fs.existsSync(p)){missing.push(`optimizerFiles: ${file}`);continue;}
    out[file]=hash(p);
  }
  manifest.optimizerFiles=out;
}
manifest.distHash=hash(path.join(root,'dist/index.js'));
manifest.desktopRoot=desktopRoot;
manifest.desktopExe=desktopExe;
const kernelPackage=path.join(desktopRoot,'node_modules/@deepseek-ai/dsh/package.json');
let kernelVersion;
if(desktopRoot.includes('.asar')&&!process.versions.electron){
  const result=require('node:child_process').spawnSync(desktopExe,
    ['-e','console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).version)',kernelPackage],
    {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true});
  if(result.status!==0){console.error('cannot read kernel version from ASAR:',result.stderr||result.error);process.exit(1);}
  kernelVersion=result.stdout.trim();
}else kernelVersion=JSON.parse(fs.readFileSync(kernelPackage,'utf8')).version;
manifest.kernelVersion=kernelVersion;
fs.writeFileSync(manifestPath,JSON.stringify(manifest,null,2)+'\n');
console.log(JSON.stringify({refreshed:true,sourceFiles:Object.keys(manifest.sourceFiles).length,forgeFiles:Object.keys(manifest.forgeFiles).length,optimizerFiles:Object.keys(manifest.optimizerFiles).length,distHash:manifest.distHash,kernelVersion,desktopRoot,desktopExe,...(missing.length?{missing}: {})},null,2));
