// UI-only synthetic fixture: no production sessions, daemon or model API.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../../dsh-project-forge/ui');
const project={id:'budget-ui',name:'工作预算验收（合成数据）',root:'synthetic',status:'active',progress:{text:'0/1'},stats:{nodeCount:0}};
let phase='deferred';
const startedAt=Date.now();
const budget={limit:500000,remind:250000,autoTidy:350000,preferTidy:400000,stop:500000,targetLow:150000,targetHigh:200000};
const server=http.createServer(async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 const json=v=>{res.setHeader('Content-Type','application/json');res.end(JSON.stringify(v))};
 if(req.url==='/session')return json({csrf:'synthetic-only',embedded:true});
 if(req.method==='GET'&&['/','/page','/panel.js','/panel.css'].includes(req.url)){
  const file=['/','/page'].includes(req.url)?'index.html':req.url.slice(1);res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(root,file)));
 }
 if(req.method==='POST'&&req.url==='/api'){
  let body='';for await(const data of req)body+=data;const msg=JSON.parse(body);let result;
  if(msg.method==='revision')result={revision:1};
  else switch(msg.action){
   case 'bootstrap':result={projects:[project],documents:[],revision:1};break;
   case 'projects.get':result={project,todos:[],capabilities:{manage:false,reason:'合成只读界面验收'},revision:1};break;
   case 'context.sessions':
   case 'flow.status':result={sessions:[{sessionId:'synthetic-1M-session',live:true,agentStatus:'busy'}],availableSessions:[]};break;
   case 'context.status':result={bound:true,stageCounts:{finished:4,current:1},protectionCounts:[{reason:'当前用户约束',count:3}],pinned:[],pressure:{state:'known',value:{windowTokens:1000000,effectiveBudgetTokens:941808,requestTokens:320000,source:'synthetic TokenMeter',measuredAt:new Date().toISOString()}},workBudget:budget,budgetAnalysis:{protectedTokens:42000,compressibleTokens:278000,batchSize:3,estimatedBatchSavingTokens:208000,estimatedRequestAfterBatch:112000,advice:'一次提交 3 个候选，宿主逐段复测；达到目标即停。',estimateNote:'合成数据：正文估算不等于宿主精确请求价格。'},automatic:{phase,reason:phase==='active'?'达到主动整理阈值':phase==='deferred'?'当前验证尚未收尾，最多 3 步 / 2 分钟；达到 35 万立即整理。':'用户暂停整理；从面板请求整理可重新开始。',steps:4,commits:1,reclaimedTokens:45000,measuredRequestReductionTokens:45000,failures:phase==='active'?1:0,deferral:phase==='deferred'?{startedAt,expiresAt:startedAt+120000,steps:2,maxSteps:3}:null,failureHistory:phase==='active'?[{at:Date.now(),step:'1:2',code:'CONTEXT_MAINTENANCE',tool:'pwsh',reason:'文件指纹请用 forge_context evidence。'}]:[]},verdict:{reason:'当前 32 万，最迟 35 万整理；目标 10 万–15 万 tokens。'}};break;
   case 'context.candidates':result={candidates:[]};break;
   case 'context.blocks':result={blocks:[]};break;
   case 'context.pending-summaries':result={requests:[]};break;
   case 'context.pause-tidy':phase='paused';result={};break;
   case 'context.request-summary':phase='active';result={requestId:'synthetic'};break;
   default:return json({ok:false,error:'Fixture does not implement this action'});
  }
  return json({ok:true,result});
 }
 res.statusCode=404;res.end();
});
server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port+'/page'));
process.stdin.resume();process.stdin.on('data',()=>server.close(()=>process.exit(0)));
