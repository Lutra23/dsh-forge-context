import test from 'node:test';
import assert from 'node:assert/strict';
import {stageT1,stageT2,render} from './stages.ts';
const issue={kind:'issue',seq:2,tool:'forge_bash',project:'p',task:'17',reason:'red'};
const green={kind:'shell',seq:3,command:'npm test',exit:0,output:'591 pass'};
const close={kind:'task',callSeq:4,seq:5,task:'17',project:'p',action:'complete'};
test('只有后续已观测绿测和结项能接受语义核销',()=>{
 const facts={items:[issue,green,close]};
 assert.deepEqual(stageT1({items:[issue,close,{...green,seq:7},{...close,callSeq:8,seq:9}]},{resolved:[{failedSeq:2,greenSeq:7}]}).retired,[]);
 assert.deepEqual(stageT1({items:[issue,green,{...close,callSeq:3}]},{resolved:[{failedSeq:2,greenSeq:3}]}).retired,[]);
 for(const seq of [1,2,4,7])assert.deepEqual(stageT1(facts,{resolved:[{failedSeq:2,greenSeq:seq}]}).retired,[]);
 assert.deepEqual(stageT1({items:[issue,green]},{resolved:[{failedSeq:2,greenSeq:3}]}).retired,[]);
 const s=stageT1(facts,{resolved:[{failedSeq:2,greenSeq:3}]});assert.deepEqual(s.retired,[{seq:2,by:3}]);assert.doesNotMatch(render(s),/未决/);
 const text=render(s);
 assert.match(text,/【物理终态印章】/);assert.match(text,/📌 原指令（逐字，0）/);
 assert.match(text,/【归档路标】/);assert.match(text,/【Why 卡】/);
});
test('T2按项目路径归并；跨工程结项不误销，重复归并为不动点',()=>{
 const file={kind:'file',seq:1,project:'p',path:'a',action:'CreateFile',node:'n1',batch:'b1'};
 const problem={...issue,tool:'project_forge'};
 const a=stageT1({items:[file,problem]});const b=stageT1({items:[{...file,seq:5,action:'EditCode'},{...close,project:'other'}]});
 const combined=stageT2([a,b]);assert.equal(combined.facts.items.filter(x=>x.kind==='file').length,1);assert.match(render(combined),/未决/);
 const netFile=combined.facts.items.find(x=>x.kind==='file');
 assert.equal(netFile.action,'CreateFile');assert.equal(netFile.origin,'created');assert.match(render(combined),/创建 a/);
 const c=stageT2([combined,stageT1({items:[{...close,seq:6}]})]);assert.deepEqual(c.retired,[{seq:2,by:6}]);assert.deepEqual(stageT2([c,c]),c);
});
test('只读阶段渲染已勘探范围、回退态渲染已排雷墓志铭、超360字指令保留中段强约束且T2幂等',()=>{
 const longUser='背景说明'.repeat(55)+'。注意：绝对不要修改旧目录 dsh-project-forge，必须只改 rust 目录。'+'后续补充说明'.repeat(35);
 const s1=stageT1({items:[
  {kind:'user',seq:1,text:longUser},
  {kind:'probe',seq:2,tool:'forge_read',target:'dsh-forge-context-v2/stages.ts'},
  {kind:'probe',seq:3,tool:'forge_query',target:'dsh-forge-context-v2/live-fold.ts'},
  {kind:'probe',seq:4,tool:'forge_read',target:'dsh-forge-context-v2/stages.ts'},
  issue,green,close,
 ]},{resolved:[{failedSeq:2,greenSeq:3}]});
 assert.equal(s1.facts.items.filter(x=>x.kind==='probe').length,0);
 assert.deepEqual(s1.probed,['dsh-forge-context-v2/stages.ts','dsh-forge-context-v2/live-fold.ts']);
 assert.equal(s1.deadEnds?.length,1);
 const fallbackRendered=render(s1);
 assert.match(fallbackRendered,/🔍 已勘探（2）：dsh-forge-context-v2\/stages\.ts ｜ dsh-forge-context-v2\/live-fold\.ts/);
 assert.match(fallbackRendered,/⚡ 已排雷（1）：#2→#3 forge_bash: red/);
 assert.match(fallbackRendered,/中段约束：[^）]*不要修改旧目录/);
 const enriched=stageT1({items:[issue,green,close]},{note:'模型已总结因果',resolved:[{failedSeq:2,greenSeq:3}]});
 assert.match(render(enriched),/⚡ 已排雷/);
 const t2=stageT2([s1,s1]);
 assert.deepEqual(stageT2([t2,t2]),t2);
});
