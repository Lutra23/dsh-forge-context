// Read-only check of actual linked artifacts. Does not delete peer packages.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict'),os=require('node:os');
const root=path.resolve(__dirname,'..'),forge=path.resolve(root,'../dsh-project-forge'),profile=process.env.DSH_PROFILE_DIR||path.join(os.homedir(),'.dsh/profiles/desktop');
const manifest=JSON.parse(fs.readFileSync(path.join(root,'docs/reliability-build.json'),'utf8'));
const hash=p=>crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
let checks=0;const check=(value,message)=>{assert(value,message);checks++};
for(const [base,files] of [[root,manifest.sourceFiles],[forge,manifest.forgeFiles],[path.join(profile,'node_modules/@zoria-lind/dsh-token-optimizer'),manifest.optimizerFiles]])for(const [file,digest] of Object.entries(files))check(hash(path.join(base,file))===digest,'Changed since validation: '+file);
check(hash(path.join(root,'dist/index.js'))===manifest.distHash,'dist differs from manifest');
for(const [file,target] of [[path.join(profile,'node_modules/@dsh-external/dsh-forge-context'),root],[path.join(forge,'node_modules/@dsh-external/dsh-forge-context'),root],[path.join(profile,'node_modules/@dsh-external/dsh-project-forge'),forge]])check(fs.realpathSync(file).toLowerCase()===target.toLowerCase(),'wrong linked directory: '+file);
const kernel=process.env.DSH_KERNEL_ROOT||manifest.desktopRoot;
const kernelPackage=path.join(kernel,'node_modules/@deepseek-ai/dsh/package.json');
let kernelVersion;
if(kernel.includes('.asar')&&!process.versions.electron){
 const result=require('node:child_process').spawnSync(process.env.DSH_DESKTOP_EXE||manifest.desktopExe||'D:/DSH/DeepSeek Harness.exe',
  ['-e',`console.log(JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).version)`,kernelPackage],
  {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},encoding:'utf8',windowsHide:true});
 assert.equal(result.status,0,'cannot inspect installed ASAR kernel version');kernelVersion=result.stdout.trim();
}else kernelVersion=JSON.parse(fs.readFileSync(kernelPackage,'utf8')).version;
check(kernelVersion===manifest.kernelVersion,'kernel changed; rerun desktop tests');
check(fs.readFileSync(path.join(forge,'preset.patch.yml'),'utf8').includes("name: '@dsh-external/dsh-forge-context'"),'preset engine missing');
console.log(JSON.stringify({passed:true,checks,distHash:manifest.distHash,activation:manifest.activation,note:'Filesystem identity only; desktop-plugin-load and reliability tests verify actual runtime resolution.'},null,2));
