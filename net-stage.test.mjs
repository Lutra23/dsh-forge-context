import test from 'node:test';
import assert from 'node:assert/strict';
import {stageT1,stageT2,render} from './stages.ts';
import {extractFacts} from './facts.ts';

const file=(seq,action,path,over={})=>({kind:'file',seq,project:'p',path,action,node:`n${seq}`,batch:`b${seq}`,...over});
const shell=(seq,over={})=>({kind:'shell',seq,callSeq:seq-1,command:'npm test',exit:0,output:'591 pass',invocationKey:'k',...over});
const issue=(seq,over={})=>({kind:'issue',seq,tool:'forge_bash',project:'p',task:'17',reason:'red',...over});
const close=(seq,over={})=>({kind:'task',seq,callSeq:seq-1,project:'p',task:'17',action:'complete',...over});
const user=(seq,text)=>({kind:'user',seq,text});
const files=stage=>stage.facts.items.filter(item=>item.kind==='file');

test('文件净动作：创建+编辑保留创建，创建+删除净零，创建+移动只留终态',()=>{
  const edited=stageT1({items:[file(1,'CreateFile','a.ts'),file(5,'EditCode','a.ts')],sourceSeqs:[1,5]});
  assert.deepEqual(files(edited).map(f=>({path:f.path,action:f.action,origin:f.origin})),
    [{path:'a.ts',action:'CreateFile',origin:'created'}]);
  const canceled=stageT1({items:[file(1,'CreateFile','tmp.ts'),file(5,'RemoveFile','tmp.ts')],sourceSeqs:[1,5]});
  assert.equal(files(canceled).length,0);
  const moved=stageT1({items:[file(1,'CreateFile','a.ts'),file(5,'MoveFile','b.ts',{from:'a.ts',to:'b.ts'})],sourceSeqs:[1,5]});
  assert.deepEqual(files(moved).map(f=>({path:f.path,action:f.action,origin:f.origin})),
    [{path:'b.ts',action:'CreateFile',origin:'created'}]);
});

test('MoveFile 源路径贯穿连乘；移走后再删只留原文件删除',()=>{
  const moved=stageT1({items:[
    file(1,'EditCode','a.ts'),
    file(3,'MoveFile','b.ts',{from:'a.ts',to:'b.ts'}),
    file(5,'MoveFile','c.ts',{from:'b.ts',to:'c.ts'}),
  ],sourceSeqs:[1,3,5]});
  const [chain]=files(moved);
  assert.equal(chain.action,'MoveFile');
  assert.equal(chain.from,'a.ts');
  assert.equal(chain.path,'c.ts');
  const removed=stageT1({items:[
    file(1,'EditCode','a.ts'),
    file(3,'MoveFile','b.ts',{from:'a.ts',to:'b.ts'}),
    file(5,'RemoveFile','b.ts'),
  ],sourceSeqs:[1,3,5]});
  const [gone]=files(removed);
  assert.equal(gone.action,'RemoveFile');
  assert.equal(gone.path,'a.ts');
  assert.doesNotMatch(render(removed),/b\.ts/);
});

test('跨代文件净动作：上一代创建、下一代删除抵消；不同工程/路径不互并',()=>{
  const born=stageT1({items:[file(1,'CreateFile','tmp.ts')],sourceSeqs:[1]});
  const gone=stageT1({items:[file(9,'RemoveFile','tmp.ts')],sourceSeqs:[9]});
  const net=stageT2([born,gone]);
  assert.equal(files(net).length,0);
  assert.match(render(net),/\[归档 #1–#9 · 0 文件/);
  const separate=stageT1({items:[
    file(1,'CreateFile','a.ts'),
    file(2,'CreateFile','b.ts',{project:'q'}),
    file(3,'RemoveFile','a.ts'),
  ],sourceSeqs:[1,2,3]});
  assert.deepEqual(files(separate).map(f=>`${f.project}:${f.path}`),['q:b.ts']);
});

test('跨代可证明核销：同 invocationKey 后绿覆盖前红，跨 T1 代仍生效',()=>{
  const red=stageT1({items:[
    shell(2,{exit:1,callSeq:1,invocationKey:'same',output:'1 fail'}),
    issue(2,{invocationKey:'same'}),
  ],sourceSeqs:[1,2]});
  const green=stageT1({items:[shell(7,{exit:0,callSeq:6,invocationKey:'same'})],sourceSeqs:[6,7]});
  const net=stageT2([red,green]);
  assert.deepEqual(net.retired,[{seq:2,by:7}]);
  assert.equal(net.facts.items.filter(item=>item.kind==='issue').length,0);
  assert.doesNotMatch(render(net),/真·未决/);
  assert.match(render(net),/1 折返/);
});

test('不相关命令的绿测、绿后复红、未决 pending 都不能核销',()=>{
  const unrelated=stageT2([
    stageT1({items:[shell(2,{exit:1,callSeq:1,invocationKey:'k1'}),issue(2,{invocationKey:'k1'})]}),
    stageT1({items:[shell(7,{exit:0,callSeq:6,invocationKey:'k2'})]}),
  ]);
  assert.deepEqual(unrelated.retired,[]);
  assert.match(render(unrelated),/真·未决（1）/);

  const regressed=stageT1({items:[
    shell(2,{exit:1,callSeq:1,invocationKey:'same'}),
    issue(2,{invocationKey:'same'}),
    shell(5,{exit:0,callSeq:4,invocationKey:'same'}),
    shell(7,{exit:1,callSeq:6,invocationKey:'same'}),
    issue(7,{invocationKey:'same'}),
  ],sourceSeqs:[1,2,4,5,6,7]});
  assert.deepEqual(regressed.retired,[]);

  const pending=stageT1({items:[
    shell(2,{exit:1,callSeq:1,invocationKey:'same'}),
    issue(2,{invocationKey:'same'}),
    shell(5,{exit:0,callSeq:4,invocationKey:'same'}),
  ],pendingShells:[{callSeq:6,invocationKey:'same'}],sourceSeqs:[1,2,4,5]});
  assert.deepEqual(pending.retired,[]);
});

test('跨代任务结项只核销同工程同任务；异工程同序号不误销',()=>{
  const red=stageT1({items:[issue(2,{tool:'project_forge'})]});
  const closed=stageT2([red,stageT1({items:[close(6)]})]);
  assert.deepEqual(closed.retired,[{seq:2,by:6}]);
  assert.doesNotMatch(render(closed),/真·未决/);
  const other=stageT2([red,stageT1({items:[close(6,{project:'other'})]})]);
  assert.deepEqual(other.retired,[]);
  assert.match(render(other),/真·未决（1）/);
});

test('同工程同路径后续 committed 写入可核销 forge_edit 失败；异路径不可',()=>{
  const repaired=stageT1({items:[
    issue(2,{tool:'forge_edit',path:'a.ts'}),
    file(7,'EditCode','a.ts'),
  ],sourceSeqs:[2,7]});
  assert.deepEqual(repaired.retired,[{seq:2,by:7}]);
  const unrelated=stageT1({items:[
    issue(2,{tool:'forge_edit',path:'a.ts'}),
    file(7,'EditCode','b.ts'),
  ],sourceSeqs:[2,7]});
  assert.deepEqual(unrelated.retired,[]);
});

test('双层交班卡：上半层原指令逐字+净动作/终态/未决/归档，下半层只放 Why',()=>{
  const stage=stageT1({items:[
    user(1,'3.4 不要动；保留原文！'),
    file(2,'CreateFile','a.ts'),
    close(5),
    shell(6,{exit:0,callSeq:5,invocationKey:'gate'}),
    issue(7,{reason:'boom'}),
  ],sourceSeqs:[1,2,5,6,7]},{note:'为什么：试错 A 方案后改道 B。'});
  const text=render(stage);
  assert.match(text,/【物理终态印章】/);
  assert.match(text,/📌 原指令（逐字，1）/);
  assert.ok(text.includes('3.4 不要动；保留原文！'));
  assert.match(text,/✅ 文件净动作（1）：创建 a\.ts/);
  assert.match(text,/✅ 任务终态：@p task=17 complete/);
  assert.match(text,/✅ 末次门禁：#6 Exit=0 npm test/);
  assert.match(text,/⚠️ 真·未决（1）：#7 forge_bash: boom/);
  assert.match(text,/【归档路标】/);
  assert.match(text,/\[归档 #1–#7 · 1 文件 \/ 1 任务 \/ 0 折返 \/ 1 未决/);
  assert.match(text,/【Why 卡】/);
  assert.ok(text.includes('为什么：试错 A 方案后改道 B。'));
  assert.doesNotMatch(text,/#2 file|#6 shell/);
});

test('净态去重：probe 明细不进 facts、重复 Why 只留一份、sourceSeqs 仍覆盖归档区间',()=>{
  const a=stageT1({items:[user(1,'u')]},{note:'why'});
  const b=stageT1({items:[{kind:'probe',seq:9,tool:'forge_query',target:'q.read:x'}],sourceSeqs:[9]},{note:'why'});
  const net=stageT2([a,b]);
  assert.deepEqual(net.notes,['why']);
  assert.deepEqual(net.sourceSeqs,[1,9]);
  assert.equal(net.facts.items.filter(item=>item.kind==='probe').length,0);
  assert.match(render(net),/#1–#9/);
  assert.deepEqual(stageT2([net,net]),net);
});

test('Why 卡合并且保留历史笔记，供 synthesize 重结晶',()=>{
  const older=stageT1({items:[user(1,'u')]},{note:'旧笔记：A 方案'});
  const newer=stageT1({items:[user(2,'v')]},{note:'新笔记：B 方案'});
  const net=stageT2([older,newer]);
  assert.deepEqual(net.notes,['旧笔记：A 方案','新笔记：B 方案']);
  const text=render(net);
  assert.match(text,/新笔记：B 方案/);
  assert.match(text,/旧笔记：A 方案/);
});

function factSession(calls) {
  const events = new Map();
  for (const call of calls) {
    const id = `call-${call.callSeq}`;
    events.set(call.callSeq, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'tool-call', id, name: call.tool, arguments: JSON.stringify(call.args) }] } },
    });
    events.set(call.resultSeq, {
      type: 'tool/result',
      data: { message: { toolCallId: id, content: [{ type: 'text', text: call.text }], isError: call.isError === true } },
    });
  }
  return { eventAt: (seq) => events.get(seq) };
}

const factsFrom = (calls) => extractFacts(
  factSession(calls),
  calls.flatMap((call) => [call.callSeq, call.resultSeq]),
);

test('invocationKey 归一化等价 workdir，并为 Windows 盘符小写化', () => {
  const shellCall = (callSeq, workdir) => ({
    callSeq,
    resultSeq: callSeq + 1,
    tool: 'forge_bash',
    args: { command: 'npm test', workdir },
    text: 'ok\n[exit code: 0]',
  });
  const relative = factsFrom([
    shellCall(1, './sub'),
    shellCall(3, 'sub/'),
    shellCall(5, 'sub'),
  ]);
  const keys = relative.items.filter((item) => item.kind === 'shell').map((item) => item.invocationKey);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);

  const windows = factsFrom([
    shellCall(1, 'C:\\Work\\Repo\\'),
    shellCall(3, 'c:/Work/Repo'),
  ]);
  const windowsKeys = windows.items.filter((item) => item.kind === 'shell').map((item) => item.invocationKey);
  assert.equal(new Set(windowsKeys).size, 1);
});

test('forge_bash run_in_background 成功回执只记 probe，不产生假未决', () => {
  const facts = factsFrom([{
    callSeq: 1,
    resultSeq: 2,
    tool: 'forge_bash',
    args: { command: 'npm test -- --watch', run_in_background: true },
    text: 'started jobId=job-7',
  }]);
  assert.equal(facts.items.filter((item) => item.kind === 'issue').length, 0);
  assert.equal(facts.items.filter((item) => item.kind === 'shell').length, 0);
  const probe = facts.items.find((item) => item.kind === 'probe');
  assert.match(probe?.target ?? '', /^background:npm test/);
});

test('exit=0 但测试摘要含失败时否决假绿；fail 0 仍为绿测', () => {
  const redText = 'ℹ tests 2\nℹ pass 0\nℹ fail 2\n[exit code: 0]';
  const red = factsFrom([{
    callSeq: 1,
    resultSeq: 2,
    tool: 'forge_bash',
    args: { command: 'npm test' },
    text: redText,
  }]);
  const redShell = red.items.find((item) => item.kind === 'shell');
  assert.equal(redShell?.exit, 1);
  assert.match(redShell?.output ?? '', /ℹ fail 2/);
  const redIssue = red.items.find((item) => item.kind === 'issue');
  assert.match(redIssue?.reason ?? '', /exit=0 但测试摘要含失败/);
  const redStage = stageT1(red);
  assert.equal(redStage.facts.items.filter((item) => item.kind === 'shell' && item.exit === 0).length, 0);
  assert.match(render(redStage), /真·未决/);

  const green = factsFrom([{
    callSeq: 1,
    resultSeq: 2,
    tool: 'forge_bash',
    args: { command: 'npm test' },
    text: 'ℹ tests 1\nℹ pass 1\nℹ fail 0\n[exit code: 0]',
  }]);
  assert.equal(green.items.filter((item) => item.kind === 'issue').length, 0);
  assert.equal(green.items.find((item) => item.kind === 'shell')?.exit, 0);
  const greenStage = stageT1(green);
  assert.equal(greenStage.facts.items.filter((item) => item.kind === 'issue').length, 0);
  assert.ok(greenStage.facts.items.some((item) => item.kind === 'shell' && item.exit === 0));
});

test('失败 forge 调用省略 projectId 时继承本跨度内 lastProject', () => {
  const facts = factsFrom([
    {
      callSeq: 1,
      resultSeq: 2,
      tool: 'forge_bash',
      args: { command: 'echo baseline', projectId: 'p' },
      text: 'ok\n[exit code: 0]',
    },
    {
      callSeq: 3,
      resultSeq: 4,
      tool: 'forge_edit',
      args: { command: 'EditCode', path: 'a.ts' },
      text: 'Error: write rejected',
      isError: true,
    },
  ]);
  const issue = facts.items.find((item) => item.kind === 'issue');
  assert.equal(issue?.project, 'p');
});

test('T1 证据字段：probe 明细、改动理由/符号与失败摘要进入 facts', () => {
  const facts = factsFrom([
    {
      callSeq: 1,
      resultSeq: 2,
      tool: 'forge_query',
      args: { code: 'return [1]' },
      text: 'query result: key finding about admission\nmore',
    },
    {
      callSeq: 3,
      resultSeq: 4,
      tool: 'forge_edit',
      args: { command: 'EditCode', path: 'a.ts', symbol: 'foo', reason: '修复 T1 证据' },
      text: 'done\n操作回执：2dff7485-1aaf-41a9-a512-472ca00eca96 · committed · @pwhyv',
    },
    {
      callSeq: 5,
      resultSeq: 6,
      tool: 'forge_bash',
      args: { command: 'npm test' },
      text: 'TypeError: boom\nℹ tests 1\nℹ fail 1\n[exit code: 1]',
    },
  ]);
  const probe = facts.items.find((item) => item.kind === 'probe');
  assert.match(probe?.detail ?? '', /key finding/);
  const edited = facts.items.find((item) => item.kind === 'file');
  assert.equal(edited?.reason, '修复 T1 证据');
  assert.equal(edited?.symbol, 'foo');
  const failed = facts.items.find((item) => item.kind === 'shell');
  assert.match(failed?.output ?? '', /TypeError: boom/);
});

test('T1 证据转录保留推理、文件改动理由与失败结果', async () => {
  const api = await import('./dist/index.mjs');
  const events = new Map([
    [1, { type: 'user/message', data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '只改 A 文件' }] } } }],
    [2, {
      type: 'assistant/message',
      data: {
        message: {
          content: [
            { type: 'reasoning', text: '先查证 T1 缺口再改' },
            { type: 'text', text: '现在开始改' },
            {
              type: 'tool-call',
              id: 'c1',
              name: 'forge_edit',
              arguments: JSON.stringify({ command: 'EditCode', path: 'a.ts', symbol: 'foo', reason: '补齐证据' }),
            },
          ],
        },
      },
    }],
    [3, { type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'AssertionError: exploded' }] } } }],
  ]);
  const tx = api.buildT1Transcript({ eventAt: (seq) => events.get(seq) }, [1, 2, 3]);
  assert.match(tx.text, /只改 A 文件/);
  assert.match(tx.text, /先查证 T1 缺口再改/);
  assert.match(tx.text, /"symbol":"foo"/);
  assert.match(tx.text, /补齐证据/);
  assert.match(tx.text, /结果·失败/);
  assert.match(tx.text, /AssertionError: exploded/);
});

test('继承用户约束跨阶段合并并在 T2 渲染展示', () => {
  const older = stageT1({ items: [user(1, '必须保留旧约束')] });
  const newer = stageT1({
    items: [user(2, '只改 a.ts')],
    constraints: [{ seq: 1, text: '必须保留旧约束' }],
  }, { note: '新笔记' });
  const net = stageT2([older, newer]);
  assert.deepEqual(net.constraints?.map((c) => c.seq), [1, 2]);
  const text = render(net);
  assert.match(text, /必须保留旧约束/);
  assert.match(text, /只改 a\.ts/);
  assert.match(text, /新笔记/);
});
