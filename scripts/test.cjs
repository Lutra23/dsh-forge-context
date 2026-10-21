const {spawnSync}=require('node:child_process');
const path=require('node:path'),fs=require('node:fs');
const kernelRoots=[process.env.DSH_KERNEL_ROOT,'D:/DSH-NEXT/DSH NEXT/resources/app.asar','D:/DSH/DSH Desktop/resources/app'].filter(Boolean);
const kernel=kernelRoots.find(p=>fs.existsSync(p));
// Current desktop ships an ordinary app directory; use Node, not its GUI exe.
const desktop=process.env.DSH_TEST_NODE||process.execPath;
const result=spawnSync(desktop,['--test','tests/probe-isolation.test.cjs','tests/reliability.test.cjs'],{cwd:path.resolve(__dirname,'..'),env:{...process.env,...kernel?{DSH_KERNEL_ROOT:kernel}:{}},encoding:'utf8',windowsHide:true});
process.stdout.write(result.stdout||'');process.stderr.write(result.stderr||'');
if(result.error)console.error(result.error);
process.exit(result.status??1);
