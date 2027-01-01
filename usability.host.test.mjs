import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const seam = (name) => import('./kernel-session-compat.mjs').then((m) => m.loadKernelModule(name));

test('V2 usability: transcript, reasoning filter, >250ms synthesis, long user clipping, post-lastUser candidates, authored summary, and T1 regular todo/cross-turn', async (t) => {
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const dir = await mkdtemp(join(tmpdir(), 'v2-usability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. T2 synthesis feeds real dialogue transcript (excluding memo-recall),
  // filters out reasoning-delta thinking chunks, and waits >250ms cleanly.
  const s = new Session('usability-t2');
  const appendUser = (kind, text) =>
    s.append('user/message', llm.createUserMessage({ source: { kind }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' }).seq;
  const appendAsst = (text, calls = []) =>
    s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        ...llm.createAssistantMessage({ content: [...(text ? [{ type: 'text', text }] : []), ...calls] }),
        source: { kind: 'model', provider: 'test', model: 'offline' },
      },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' }).seq;

  s.append('turn/start', { turn: 1 });
  s.append('step/start', { turn: 1, step: 1 });
  const longPasted = '长粘贴分析开头：必须保留核心接口约束。' + '冗余背景内容 '.repeat(260) + '长粘贴分析结尾：禁止强行退出。';
  appendUser('user', longPasted);
  appendUser('memo-recall', 'SECRET_RECALL_SHOULD_NEVER_ENTER_TRANSCRIPT');
  appendAsst('经排查发现 250ms 超时与丢弃助手正文导致摘要为空。' + '补充推演 '.repeat(80));
  for (let i = 0; i < 8; i++) {
    appendAsst('中间分析结论 #' + i + ' ' + '细节日志 '.repeat(120));
  }
  appendUser('user', '当前最新指令保留在表面');
  for (let i = 0; i < 8; i++) {
    appendUser('runtime-context', 'tail context ' + i);
  }
  s.append('step/end', { turn: 1, step: 1 });
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  // Verify long single-prompt tail candidates are discovered even after lastUser?
  // Here we also check post-lastUser discovery on a dedicated long-turn session:
  const longTurn = new Session('long-single-prompt');
  longTurn.append('turn/start', { turn: 1 });
  longTurn.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '单一长指令一直做到底' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 14; i++) {
    longTurn.append('assistant/message', {
      turn: 1,
      step: i + 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: `第 ${i} 步调研结果 ` + '证据细节 '.repeat(120) }] }), source: { kind: 'model', provider: 'test', model: 'offline' } },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
  }
  const longCands = api.listCandidates(longTurn).candidates;
  assert.ok(longCands.length >= 1 && longCands[0].sourceSeqs.length >= 5, 'listCandidates must expose older rounds after single lastUser');
  longTurn.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

  // Verify T2 >250ms synthesis succeeds, receives transcript without memo-recall,
  // drops reasoning-delta, and clips the 2600+ char user echo!
  const cands = api.listCandidates(s).candidates;
  assert.ok(cands.length >= 2, 'expected at least 2 candidates split by active memo-recall');
  let capturedPayloads = [];
  const t2Options = { ...api.readT2DraftOptions('absent'), enabled: true, provider: 'gpt', model: 'gpt-5.6-luna', timeoutMs: 5000 };
  const noteRuntime = {
    async *stream(opts) {
      capturedPayloads.push(JSON.parse(opts.messages[0].content));
      await new Promise((r) => setTimeout(r, 320)); // > 250ms old grace cutoff!
      yield { type: 'reasoning-delta', text: '**Planning hidden chain of thought**' };
      yield { type: 'text-delta', text: '已确认根因：移除 250ms 截断并注入真实对话转录，核心接口约束保持不变。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const deps = {
    sessions: { flush: async () => true },
    writeRegion: (ss, span, a, sig) =>
      api.writeRegionDirectly(ss, { ...a, start: span.start, end: span.end, shadowedSeqs: span.sourceSeqs, shadowedTokenCount: 4000, text: a.summary[0].text }, sig),
    t2Options,
    noteRuntime,
  };
  const requests = cands.map((c, i) => api.resolveCompactParams(s, { candidateId: c.candidateId, operationId: 'usability-t2-' + i, hint: '保留核心约束' }));
  assert.ok(requests.every((r) => r.autoDraft === true));
  const res = await api.compactBatchWithSummaries(deps, s, requests);
  assert.equal(res.failure, null);
  assert.equal(res.outcomes.length, cands.length);
  const combinedTranscript = capturedPayloads.map((p) => p.transcript || '').join('\n');
  assert.match(combinedTranscript, /经排查发现 250ms 超时与丢弃助手正文导致摘要为空/);
  assert.doesNotMatch(combinedTranscript, /SECRET_RECALL_SHOULD_NEVER_ENTER_TRANSCRIPT/);
  const rendered = JSON.stringify(s.deriveMessages());
  assert.match(rendered, /已确认根因：移除 250ms 截断并注入真实对话转录/);
  assert.doesNotMatch(rendered, /Planning hidden chain of thought/);
  assert.match(rendered, /全文 1854 字，调 forge_context read/);
  assert.doesNotMatch(rendered, /(?:冗余背景内容 ){30}/);

  // 2. Authored summary via resolveCompactParams (without passing autoDraft:false) actually lands!
  const authoredCand = api.listCandidates(longTurn).candidates[0];
  const authoredParams = api.resolveCompactParams(longTurn, {
    candidateId: authoredCand.candidateId,
    operationId: 'usability-authored',
    summary: { summary: '手工提炼摘要：前 6 步调研已确认架构边界。', decisions: ['保留双层印章结构'], nextAction: '继续集成宿主接线' },
  });
  assert.equal(authoredParams.autoDraft, false);
  const authoredRes = await api.compactWithSummary(
    { sessions: { flush: async () => true }, writeRegion: (ss, span, a, sig) => api.writeRegionDirectly(ss, { ...a, start: span.start, end: span.end, shadowedSeqs: span.sourceSeqs, shadowedTokenCount: 3000, text: a.summary[0].text }, sig) },
    longTurn,
    authoredParams,
  );
  assert.equal(authoredRes.receipt.status, 'committed');
  assert.match(JSON.stringify(longTurn.deriveMessages()), /手工提炼摘要：前 6 步调研已确认架构边界/);
  assert.match(JSON.stringify(longTurn.deriveMessages()), /保留双层印章结构/);

  // 3. T1 triggers across time-context injections, across turns, and on regular todo_write!
  const t1 = new Session('usability-t1-regular-todo');
  const hooks = new Map();
  let t1NoteCalls = 0;
  api.attachLiveFold(
    { on: (k, v) => hooks.set(k, v) },
    api.resolveLiveFoldOptions({
      enabled: true,
      mode: 'commit',
      minBellyTokens: 100,
      logPath: join(dir, 't1.jsonl'),
      stageNote: { enabled: true, route: { provider: 'gpt', model: 'gpt-5.6-luna' }, timeoutMs: 3000 },
    }, ''),
    {
      sessions: { flush: async () => true },
      noteRuntime: {
        async *stream() {
          t1NoteCalls += 1;
          await new Promise((r) => setTimeout(r, 120));
          yield { type: 'text-delta', text: '1. 落点：普通 Todo 已完成。\n2. 改动与验证：完成调研。\n3. 保留决策：无。\n4. 剩余待办：无。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    },
  );
  const emit = (type, data, surface = false) => {
    const ev = t1.append(type, data, surface ? { surfaceOp: 'append' } : {});
    hooks.get('session/event')(t1, ev);
    return ev.seq;
  };
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '完成普通 Todo 任务' }] }), true);
  emit('todo/write', { todos: [{ content: '第一步排查', status: 'in_progress' }] });
  const callSpec = { type: 'tool-call', id: 'c1', name: 'forge_read', arguments: JSON.stringify({ command: 'ReadCode', path: 'a.ts' }) };
  emit('assistant/message', { turn: 1, step: 1, message: { ...llm.createAssistantMessage({ content: [callSpec] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'forge_read', arguments: callSpec.arguments });
  const r1 = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'read result '.repeat(180) }], isError: false }) }, true);
  // Inject time-context mid-stage (must NOT wipe stage start!)
  emit('user/message', llm.createUserMessage({ source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled' }] }), true);
  emit('step/end', { turn: 1, step: 1 });
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  // Turn 2 closes the regular todo_write!
  emit('turn/start', { turn: 2 });
  emit('step/start', { turn: 2, step: 1 });
  const callSpec2 = { type: 'tool-call', id: 'c2', name: 'todo_write', arguments: '{}' };
  emit('assistant/message', { turn: 2, step: 1, message: { ...llm.createAssistantMessage({ content: [callSpec2] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit('tool/call', { turn: 2, step: 1, callId: 'c2', name: 'todo_write', arguments: '{}' });
  emit('todo/write', { todos: [{ content: '第一步排查', status: 'completed' }] });
  emit('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: 'ok' }], isError: false }) }, true);
  emit('step/end', { turn: 2, step: 1 });
  emit('turn/end', { turn: 2, reason: { kind: 'completed' } });

  await hooks.get('agent/status')({ status: 'idle', agent: { session: t1, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  assert.equal(t1NoteCalls, 1, 'T1 stageNote must run and await model note cleanly');
  assert.ok(!t1.surface.nodes.includes(r1), 'r1 across time-context & turn boundary must fold into T1 checkpoint');
  assert.match(JSON.stringify(t1.deriveMessages()), /普通 Todo 已完成/);
});

test('V2 fixes: pwsh literal sandbox safety, sb:<seq> read lookup, and supersededOpenIssues retirement', async () => {
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const s = new Session('v2-three-fixes');
  const addUser = (text) =>
    s.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' }).seq;
  const addPwsh = (turn, id, cmd, text, isError = false) => {
    const call = s.append('assistant/message', {
      turn,
      step: 1,
      message: {
        ...llm.createAssistantMessage({ content: [{ type: 'tool-call', id, name: 'pwsh', arguments: JSON.stringify({ command: cmd }) }] }),
        source: { kind: 'model', provider: 'test', model: 'offline' },
      },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    s.append('tool/call', { turn, step: 1, callId: id, name: 'pwsh', arguments: JSON.stringify({ command: cmd }) });
    const res = s.append('tool/result', {
      turn,
      step: 1,
      message: llm.createToolResultMessage({ callId: id, content: [{ type: 'text', text }], isError }),
    }, { surfaceOp: 'append' });
    return { callSeq: call.seq, resSeq: res.seq };
  };

  s.append('turn/start', { turn: 1 });
  addUser('排查并清理旧状态');
  // 1. pwsh reading source code containing `[sandbox:` / `[timedOut: true]` literal must NOT become an issue
  const literalRead = addPwsh(1, 'p1', 'Get-Content facts.ts', "const re = /\\[sandbox:|\\[timedOut: true\\]/;\nreturn 'ok ' + 'padding '.repeat(260);");
  // 2. pwsh with standalone sandbox denial line MUST still become an issue
  const realDeny = addPwsh(1, 'p2', 'Get-Content secret.txt', "[sandbox: file access denied under read-only mode]\n" + 'detail '.repeat(260));
  // 3. pwsh failing with exit code 1 MUST become an issue
  const realFail = addPwsh(1, 'p3', 'node check.cjs', "FAIL probe\n[exit code: 1]");
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  s.append('turn/start', { turn: 2 });
  addUser('保留最新用户边界');
  for (let i = 0; i < 8; i++) {
    s.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'tail pad ' + i }] }), { surfaceOp: 'append' });
  }
  s.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

  const cands1 = api.listCandidates(s).candidates;
  assert.equal(cands1.length, 1);
  const req1 = api.resolveCompactParams(s, {
    candidateId: cands1[0].candidateId,
    operationId: 'fix-round-1',
    summary: { summary: '首轮打包保留真实未决项。' },
  });
  const deps = {
    sessions: { flush: async () => true },
    writeRegion: (ss, span, a, sig) =>
      api.writeRegionDirectly(ss, { ...a, start: span.start, end: span.end, shadowedSeqs: span.sourceSeqs, shadowedTokenCount: 2500, text: a.summary[0].text }, sig),
  };
  const r1 = await api.compactWithSummary(deps, s, req1);
  assert.equal(r1.receipt.status, 'committed');
  const sbId = r1.summaryBlock.blockId;
  assert.match(sbId, /^sb:\d+$/);

  // sb:<seq> reads summary block; sb:<nonSummarySeq> is rejected
  const idx = api.buildBlockIndex(s);
  const sbRead = api.readPage(idx, { blockId: sbId, maxBlocks: 1 });
  assert.equal(sbRead.invalid, undefined);
  assert.equal(sbRead.items.length, 1);
  assert.match(sbRead.items[0].text, /首轮打包保留真实未决项/);
  assert.equal(api.readAll(idx, sbId).text, sbRead.items[0].text);
  assert.equal(api.blockById(idx, `sb:${literalRead.resSeq}`), null);

  // literalRead must NOT appear in openIssues, while realDeny and realFail MUST appear
  const snap1 = api.readContextSnapshot(s);
  const status1 = api.getSharedPanelService().handle(s).status();
  assert.equal(snap1.sessionId, s.id);
  assert.ok(!status1.openObjectives.openIssues.some((x) => x.includes('const re =')));
  assert.equal(status1.openObjectives.openIssues.length, 2);
  assert.ok(!sbRead.items[0].text.includes(`#${literalRead.resSeq} pwsh`));
  assert.match(sbRead.items[0].text, new RegExp(`#${realDeny.resSeq} pwsh:`));
  assert.match(sbRead.items[0].text, new RegExp(`#${realFail.resSeq} pwsh:`));

  // Add second turn payload so checkpoint + new turn exceeds gain threshold, then retire both issues via supersededOpenIssues
  s.append('turn/start', { turn: 3 });
  addPwsh(3, 'p4', 'npm test', 'all pass ' + 'green '.repeat(400));
  s.append('turn/end', { turn: 3, reason: { kind: 'completed' } });
  s.append('turn/start', { turn: 4 });
  addUser('最终收尾指令');
  for (let i = 0; i < 8; i++) {
    s.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'tail pad2 ' + i }] }), { surfaceOp: 'append' });
  }
  s.append('turn/end', { turn: 4, reason: { kind: 'completed' } });

  const cands2 = api.listCandidates(s).candidates;
  const req2 = api.resolveCompactParams(s, {
    candidateId: cands2[0].candidateId,
    operationId: 'fix-round-2',
    summary: {
      summary: '已人工核销两条历史未决探针。',
      supersededOpenIssues: [`#${realDeny.resSeq}`, 'FAIL probe'],
    },
  });
  const r2 = await api.compactWithSummary(deps, s, req2);
  assert.equal(r2.receipt.status, 'committed');
  const status2 = api.getSharedPanelService().handle(s).status();
  assert.deepEqual(status2.openObjectives.openIssues, []);
  const sb2 = api.readAll(api.buildBlockIndex(s), r2.summaryBlock.blockId);
  assert.equal(sb2.invalid, undefined);
  assert.doesNotMatch(sb2.text, /真·未决/);

  // Also verify autoDraft=true + summary:{supersededOpenIssues:[...]} through Synthesizer
  const autoCand = new Session('v2-auto-superseded');
  autoCand.append('turn/start', { turn: 1 });
  autoCand.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '清理自动摘要旧未决项' }] }), { surfaceOp: 'append' });
  addPwshOn(autoCand, 1, 'a1', 'node old.cjs', 'OLD_FAIL_REASON\n[exit code: 1]');
  autoCand.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  autoCand.append('turn/start', { turn: 2 });
  autoCand.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '最新界限' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 8; i++) autoCand.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'pad ' + i }] }), { surfaceOp: 'append' });
  autoCand.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
  function addPwshOn(sess, turn, id, cmd, text) {
    sess.append('assistant/message', { turn, step: 1, message: { ...llm.createAssistantMessage({ content: [{ type: 'tool-call', id, name: 'pwsh', arguments: JSON.stringify({ command: cmd }) }] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, { surfaceOp: 'append' });
    sess.append('tool/call', { turn, step: 1, callId: id, name: 'pwsh', arguments: JSON.stringify({ command: cmd }) });
    sess.append('tool/result', { turn, step: 1, message: llm.createToolResultMessage({ callId: id, content: [{ type: 'text', text: text + '\n' + 'padding '.repeat(450) }], isError: false }) }, { surfaceOp: 'append' });
  }
  const ac = api.listCandidates(autoCand).candidates[0];
  const autoReq = api.resolveCompactParams(autoCand, {
    candidateId: ac.candidateId,
    operationId: 'auto-sup-1',
    summary: { supersededOpenIssues: ['OLD_FAIL_REASON'] },
  });
  assert.equal(autoReq.autoDraft, true);
  const autoRes = await api.compactWithSummary({
    ...deps,
    t2Options: { ...api.readT2DraftOptions('absent'), enabled: true, provider: 'gpt', model: 'gpt-5.6-luna', timeoutMs: 2000 },
    noteRuntime: {
      async *stream() {
        yield { type: 'text-delta', text: '自动摘要同时退役旧未决项。' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  }, autoCand, autoReq);
  assert.equal(autoRes.receipt.status, 'committed');
  assert.deepEqual(api.getSharedPanelService().handle(autoCand).status().openObjectives.openIssues, []);
});

test('StageMarks waits for all parallel tool results in a step before closing T1 pre-step tail fold', async (t) => {
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const dir = await mkdtemp(join(tmpdir(), 'v2-parallel-mark-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = new Session('v2-parallel-t1-tail');
  const hooks = new Map();
  api.attachLiveFold(
    { on: (k, v) => hooks.set(k, v) },
    api.resolveLiveFoldOptions({
      enabled: true,
      mode: 'commit',
      minBellyTokens: 100,
      logPath: join(dir, 't1-parallel.jsonl'),
      stageNote: { enabled: false },
    }, ''),
    { sessions: { flush: async () => true } },
  );
  const emit = (type, data, surface = false) => {
    const ev = s.append(type, data, surface ? { surfaceOp: 'append' } : {});
    hooks.get('session/event')(s, ev);
    return ev.seq;
  };
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '并行提交两个任务并触发尾切' }] }), true);
  const readCall = { type: 'tool-call', id: 'r1', name: 'forge_read', arguments: JSON.stringify({ command: 'ReadCode', path: 'a.ts' }) };
  emit('assistant/message', { turn: 1, step: 1, message: { ...llm.createAssistantMessage({ content: [readCall] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'r1', name: 'forge_read', arguments: readCall.arguments });
  const r1Seq = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'r1', content: [{ type: 'text', text: 'payload '.repeat(180) }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 1 });

  emit('step/start', { turn: 1, step: 2 });
  const c1 = { type: 'tool-call', id: 'c1', name: 'project_forge', arguments: JSON.stringify({ command: 'TaskAction', projectId: 'p1', taskAction: 'complete', taskId: 1 }) };
  const c2 = { type: 'tool-call', id: 'c2', name: 'project_forge', arguments: JSON.stringify({ command: 'TaskAction', projectId: 'p2', taskAction: 'complete', taskId: 2 }) };
  emit('assistant/message', { turn: 1, step: 2, message: { ...llm.createAssistantMessage({ content: [c1, c2] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 2, callId: 'c1', name: 'project_forge', arguments: c1.arguments });
  const res1 = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '操作回执：aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa · committed' }], isError: false }) }, true);
  emit('tool/call', { turn: 1, step: 2, callId: 'c2', name: 'project_forge', arguments: c2.arguments });
  const res2 = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: '操作回执：bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 2 });

  // Pre-step for step 3 runs while turn is still open: tail fold MUST commit and cover BOTH parallel results!
  await hooks.get('agent/pre-step')({ agent: { session: s }, signal: new AbortController().signal }, () => undefined);
  assert.ok(!s.surface.nodes.includes(r1Seq), 'stage payload should be folded at pre-step');
  assert.ok(!s.surface.nodes.includes(res1), 'first parallel complete result must be folded');
  assert.ok(!s.surface.nodes.includes(res2), 'second parallel complete result must also be included in the tail fold');
  const card = s.deriveMessages().find((m) => m.source?.kind === 'compact-checkpoint');
  assert.ok(card, 'T1 compact-checkpoint must be produced');
  const cardText = JSON.stringify(card);
  assert.match(cardText, /@p1 task=1 complete/);
  assert.match(cardText, /@p2 task=2 complete/);

  // Parallel todo_write + sibling read where forge-task-context precedes pre-step -> idle MUST still fold cleanly!
  const s2 = new Session('v2-parallel-t1-idle');
  const hooks2 = new Map();
  api.attachLiveFold(
    { on: (k, v) => hooks2.set(k, v) },
    api.resolveLiveFoldOptions({
      enabled: true,
      mode: 'commit',
      minBellyTokens: 100,
      logPath: join(dir, 't1-parallel-idle.jsonl'),
      stageNote: { enabled: false },
    }, ''),
    { sessions: { flush: async () => true } },
  );
  const emit2 = (type, data, surface = false) => {
    const ev = s2.append(type, data, surface ? { surfaceOp: 'append' } : {});
    hooks2.get('session/event')(s2, ev);
    return ev.seq;
  };
  emit2('turn/start', { turn: 1 });
  emit2('step/start', { turn: 1, step: 1 });
  emit2('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '并行 todo_write + read' }] }), true);
  emit2('todo/write', { todos: [{ content: '并行项', status: 'in_progress' }] });
  const tc1 = { type: 'tool-call', id: 'tc1', name: 'todo_write', arguments: '{}' };
  const tc2 = { type: 'tool-call', id: 'tc2', name: 'forge_read', arguments: JSON.stringify({ command: 'ReadCode', path: 'b.ts' }) };
  emit2('assistant/message', { turn: 1, step: 1, message: { ...llm.createAssistantMessage({ content: [tc1, tc2] }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit2('tool/call', { turn: 1, step: 1, callId: 'tc1', name: 'todo_write', arguments: '{}' });
  emit2('todo/write', { todos: [{ content: '并行项', status: 'completed' }] });
  const tr1 = emit2('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'tc1', content: [{ type: 'text', text: 'ok' }], isError: false }) }, true);
  emit2('tool/call', { turn: 1, step: 1, callId: 'tc2', name: 'forge_read', arguments: tc2.arguments });
  const tr2 = emit2('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'tc2', content: [{ type: 'text', text: 'sibling '.repeat(200) }], isError: false }) }, true);
  emit2('step/end', { turn: 1, step: 1 });
  // Simulate another pre-step plugin appending forge-task-context before live-fold runs, then final reply & turn/end -> idle
  emit2('user/message', llm.createUserMessage({ source: { kind: 'forge-task-context' }, content: [{ type: 'text', text: '接力' }] }), true);
  await hooks2.get('agent/pre-step')({ agent: { session: s2 }, signal: new AbortController().signal }, () => undefined);
  assert.ok(s2.surface.nodes.includes(tr2), 'pre-step defers when trailing derived context sits after mark');
  emit2('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await hooks2.get('agent/status')({ status: 'idle', agent: { session: s2, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  assert.ok(!s2.surface.nodes.includes(tr1) && !s2.surface.nodes.includes(tr2), 'idle sweep must fold BOTH parallel results cleanly without split-tool-pair');

  // Same-turn T1 prewarm followed by tail append before idle MUST reuse the single prewarmed model call (noteCalls === 1)
  // AND prepare() with a review callback that resolves to {} (fallback) must still retain assistantFallbackNote!
  const s3 = new Session('v2-same-turn-prewarm-tail-append');
  const hooks3 = new Map();
  let s3NoteCalls = 0;
  api.attachLiveFold(
    { on: (k, v) => hooks3.set(k, v) },
    api.resolveLiveFoldOptions({
      enabled: true,
      mode: 'commit',
      minBellyTokens: 100,
      logPath: join(dir, 't1-same-turn-reuse.jsonl'),
      stageNote: { enabled: true, route: { provider: 'gpt', model: 'gpt-5.6-luna' }, timeoutMs: 3000 },
    }, ''),
    {
      sessions: { flush: async () => true },
      noteRuntime: {
        async *stream() {
          s3NoteCalls += 1;
          yield { type: 'text-delta', text: '1. 落点：同回合预热跨尾追加复用成功。\n2. 改动与验证：noteCalls=1。\n3. 保留决策：stageKey 不突变为 cross。\n4. 剩余待办：无。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    },
  );
  const emit3 = (type, data, surface = false) => {
    const ev = s3.append(type, data, surface ? { surfaceOp: 'append' } : {});
    hooks3.get('session/event')(s3, ev);
    return ev.seq;
  };
  emit3('turn/start', { turn: 1 });
  emit3('step/start', { turn: 1, step: 1 });
  emit3('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试同回合预热在尾追加后于 idle 复用' }] }), true);
  emit3('todo/write', { todos: [{ content: '同回合项', status: 'in_progress' }] });
  const sc1 = { type: 'tool-call', id: 'sc1', name: 'todo_write', arguments: '{}' };
  const sc2 = { type: 'tool-call', id: 'sc2', name: 'forge_read', arguments: JSON.stringify({ command: 'ReadCode', path: 'c.ts' }) };
  emit3('assistant/message', { turn: 1, step: 1, message: { ...llm.createAssistantMessage({ content: [sc1, sc2], text: '助手结论：探针已读完 c.ts。' }), source: { kind: 'model', provider: 'test', model: 'offline' } }, stream: [], usage: {} }, true);
  emit3('tool/call', { turn: 1, step: 1, callId: 'sc1', name: 'todo_write', arguments: '{}' });
  emit3('todo/write', { todos: [{ content: '同回合项', status: 'completed' }] });
  const sr1 = emit3('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'sc1', content: [{ type: 'text', text: 'ok' }], isError: false }) }, true);
  emit3('tool/call', { turn: 1, step: 1, callId: 'sc2', name: 'forge_read', arguments: sc2.arguments });
  const sr2 = emit3('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'sc2', content: [{ type: 'text', text: 'reuse '.repeat(220) }], isError: false }) }, true);
  emit3('step/end', { turn: 1, step: 1 });
  // Give background prewarm a tick to settle, then append a trailing message so sr2 is no longer atTail
  await new Promise((r) => setTimeout(r, 30));
  emit3('user/message', llm.createUserMessage({ source: { kind: 'forge-task-context' }, content: [{ type: 'text', text: '尾追加' }] }), true);
  emit3('turn/end', { turn: 1, reason: { kind: 'completed' } });
  await hooks3.get('agent/status')({ status: 'idle', agent: { session: s3, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  assert.ok(!s3.surface.nodes.includes(sr1) && !s3.surface.nodes.includes(sr2), 'idle sweep must fold s3 stage');
  assert.equal(s3NoteCalls, 1, 'idle sweep must reuse the same-turn prewarm across tail append without re-calling sidecar LLM');
  assert.match(JSON.stringify(s3.deriveMessages()), /同回合预热跨尾追加复用成功/);

  // Verify prepare() keeps assistantFallbackNote when opts.review is provided but resolves to empty {}
  const s4 = new Session('v2-prepare-fallback-note');
  s4.append('turn/start', { turn: 1 });
  s4.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试回退笔记' }] }), { surfaceOp: 'append' });
  const a4 = s4.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      ...llm.createAssistantMessage({ content: [{ type: 'text', text: '助手结论：这是降级时必须保留的对话摘录。' }, { type: 'tool-call', id: 'f4', name: 'forge_read', arguments: '{"command":"ReadCode","path":"d.ts"}' }] }),
      source: { kind: 'model', provider: 'test', model: 'offline' },
    },
    stream: [],
    usage: {},
  }, { surfaceOp: 'append' }).seq;
  s4.append('tool/call', { turn: 1, step: 1, callId: 'f4', name: 'forge_read', arguments: '{"command":"ReadCode","path":"d.ts"}' });
  const r4 = s4.append('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'f4', content: [{ type: 'text', text: 'body '.repeat(200) }], isError: false }) }, { surfaceOp: 'append' }).seq;
  s4.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  s4.append('turn/start', { turn: 2 });
  s4.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '下一轮' }] }), { surfaceOp: 'append' });
  const prep4 = await api.prepare(s4, {
    operationId: 'test-empty-review-fallback',
    tier: 'T1',
    seqs: [a4, r4],
    count: (parts) => api.estimateContentTokens(parts),
    review: async () => ({}),
  });
  assert.match(prep4.request.summaryText, /这是降级时必须保留的对话摘录/, 'prepare() must keep assistantFallbackNote when review resolves to empty {}');
});
