import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const seam = (name) => import('./kernel-session-compat.mjs').then((m) => m.loadKernelModule(name));
const noteRuntime = (text) => ({
  async *stream() {
    yield { type: 'text-delta', text };
    yield { type: 'finish', reason: { kind: 'stop' } };
  },
});
const emitInto = (session, hooks) => (type, data, surface = false) => {
  const event = session.append(type, data, surface ? { surfaceOp: 'append' } : {});
  hooks.get('session/event')?.(session, event);
  return event.seq;
};
const assistant = (llm, content) => ({
  ...llm.createAssistantMessage({ content }),
  source: { kind: 'model', provider: 'fixture', model: 'offline' },
});

async function mountT1(api, Session, llm, { id, dir, note, stageNote = true, prewrite = false, prewriteText = '✓ 日记已写入: 溟月的开发/fixture.txt', header }) {
  const session = header === undefined ? new Session(id) : new Session(id, [], header);
  const hooks = new Map();
  const runtime = { sessions: { flush: async () => true }, ...(stageNote && note !== undefined ? { noteRuntime: noteRuntime(note) } : {}) };
  api.attachLiveFold(
    { on: (key, value) => hooks.set(key, value) },
    api.resolveLiveFoldOptions({
      enabled: true, mode: 'commit', minBellyTokens: 100, logPath: join(dir, `${id}.jsonl`),
      stageNote: stageNote ? { enabled: true, route: { provider: 'fixture', model: 'note' }, timeoutMs: 3000 } : { enabled: false },
    }, ''),
    runtime,
  );
  const emit = emitInto(session, hooks);
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '完成一个真实阶段' }] }), true);
  const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 1, projectId: 'p' });
  const closeSpec = { type: 'tool-call', id: 'close', name: 'project_forge', arguments: closeArgs };
  const diarySpec = { type: 'tool-call', id: 'diary-pre', name: 'dailynote_write', arguments: '{}' };
  emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, prewrite ? [closeSpec, diarySpec] : [closeSpec]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'close', name: 'project_forge', arguments: closeArgs });
  let diarySeq;
  if (prewrite) {
    emit('tool/call', { turn: 1, step: 1, callId: 'diary-pre', name: 'dailynote_write', arguments: '{}' });
    diarySeq = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'diary-pre', content: [{ type: 'text', text: prewriteText }], isError: false }) }, true);
  }
  const resultSeq = emit('tool/result', {
    turn: 1, step: 1,
    message: llm.createToolResultMessage({ callId: 'close', content: [{ type: 'text', text: 'history '.repeat(500) + '\n操作回执：11111111-1111-4111-8111-111111111111 · committed' }], isError: false }),
  }, true);
  emit('step/end', { turn: 1, step: 1 });
  const decision = { kind: 'enter', messages: [] };
  const out = await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => decision);
  return { session, hooks, emit, resultSeq, diarySeq, out };
}

test('T1 worthy tail holds, diary write appends tail, idle commits through allowTailAppend', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-diary-hold-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const note = '1. 落点：阶段已闭合。\n2. 改动与验证：T1 已完成。\n3. 保留决策：无。\n4. 剩余待办：无。\n【日记检视】worthy: yes | kind: dev | reason: 完成真实 T1 闭环';
  const { session, hooks, emit, resultSeq, out } = await mountT1(api, Session, llm, { id: 't1-diary-hold', dir, note });
  const nudge = out.messages.find((message) => message.source?.kind === 'forge-context-notice' && message.source?.form === 'diary-nudge');
  assert.ok(nudge, 'pre-step must append a diary nudge');
  assert.equal(nudge.source.tier, 'T1');
  assert.equal(nudge.source.diaryKind, 'dev');
  assert.match(nudge.source.operationId, /^T1:/);
  assert.match(nudge.content[0].text, /<system-reminder>/);
  assert.ok(session.surface.nodes.includes(resultSeq), 'held fold must not commit before idle');

  const spec = { type: 'tool-call', id: 'diary-tail', name: 'dailynote_write', arguments: '{}' };
  emit('assistant/message', { turn: 1, step: 2, message: assistant(llm, [spec]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 2, callId: 'diary-tail', name: 'dailynote_write', arguments: '{}' });
  const diarySeq = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'diary-tail', content: [{ type: 'text', text: '✓ 日记已写入: 溟月的开发/fixture.txt' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 2 });
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

  await hooks.get('agent/status')({
    status: 'idle',
    agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) },
  });
  assert.ok(!session.surface.nodes.includes(resultSeq), 'held fold must commit at idle');
  assert.ok(session.surface.nodes.includes(diarySeq), 'tail diary write must survive the held commit');
  assert.ok(session.snapshotEvents().some((event) => event.type === 'compaction/end' && event.data?.error === undefined));
  const logs = (await readFile(join(dir, 't1-diary-hold.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(logs.some((row) => row.decision === 'hold' && row.reason === 'diary-nudge'));
  assert.ok(logs.some((row) => row.decision === 'commit' && row.window === 'idle-held'));
});

test('T1 worthy=false, fallback, subagent and already-written diary all commit on the original path', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-diary-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const cases = [
    { id: 't1-worthy-no', note: '正文。\n【日记检视】worthy: no | kind: dev | reason: 纯机械流水' },
    { id: 't1-fallback', note: undefined, stageNote: false },
    { id: 't1-subagent', note: '正文。\n【日记检视】worthy: yes | kind: dev | reason: 子代理也真实完成', header: { ...new Session('t1-subagent').header, parentSession: 'parent-session' } },
    { id: 't1-already-written', note: '正文。\n【日记检视】worthy: yes | kind: dev | reason: 已经写过日记', prewrite: true },
  ];
  for (const item of cases) {
    const { session, out, resultSeq } = await mountT1(api, Session, llm, { ...item, dir });
    assert.ok(!out.messages.some((message) => message.source?.form === 'diary-nudge'), `${item.id} must not nudge`);
    assert.ok(!session.surface.nodes.includes(resultSeq), `${item.id} must commit through the original path`);
  }
});

test('T1: a dailynote_write rejected by the VCP whitelist (normal text, isError:false) does not count as written — the tail still nudges and holds', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-diary-reject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const note = '1. 落点：阶段已闭合。\n2. 改动与验证：T1 已完成。\n3. 保留决策：无。\n4. 剩余待办：无。\n【日记检视】worthy: yes | kind: dev | reason: 拒绝写不算已写';
  const cases = [
    { id: 't1-diary-rejected', text: '**拒绝**: 目录「Nova」不在写白名单（溟月的开发、溟月的直觉、溟月）。改配置 writeFolders 或换目录。', nudge: true },
    { id: 't1-diary-precheck', text: '**更新被预检拦截**: target 在「溟月的开发/x」只找到模糊相似段，非逐字原文。', nudge: true },
    { id: 't1-diary-confirmed', text: '✓ 日记已写入: 溟月的开发/2026-12-02-fixture.txt [索引queued]', nudge: false },
  ];
  for (const item of cases) {
    const { session, out, resultSeq } = await mountT1(api, Session, llm, { ...item, dir, note, prewrite: true, prewriteText: item.text });
    assert.equal(out.messages.some((message) => message.source?.form === 'diary-nudge'), item.nudge, `${item.id}: nudge expectation`);
    assert.equal(session.surface.nodes.includes(resultSeq), item.nudge, `${item.id}: rejected write must keep the fold held, ✓ receipt must commit on the original path`);
  }
});

test('T2 prewarm diary verdict survives a tail append and commits at idle without recomputation', async () => {
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session('t2-diary-tail');
  session.append('turn/start', { turn: 1 });
  session.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '最新边界：保留真实用户约束' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 14; i += 1) {
    session.append('assistant/message', {
      turn: 1, step: i + 1,
      message: assistant(llm, [{ type: 'text', text: `第 ${i} 步调研结果 ` + '证据细节 '.repeat(120) }]),
      stream: [], usage: {},
    }, { surfaceOp: 'append' });
  }
  session.append('step/end', { turn: 1, step: 14 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const candidate = api.listCandidates(session).candidates[0];
  assert.ok(candidate);
  const params = api.resolveCompactParams(session, { candidateId: candidate.candidateId, operationId: 't2-diary-idle' });
  const t2Options = { ...api.readT2DraftOptions('absent'), enabled: true, provider: 'fixture', model: 'fixture-t2', timeoutMs: 5000 };
  let calls = 0;
  const deps = {
    sessions: { flush: async () => true },
    t2Options,
    noteRuntime: {
      async *stream() {
        calls += 1;
        yield { type: 'text-delta', text: '模型摘要正文。\n【日记检视】worthy: yes | kind: dev | reason: T2 真实工程增量' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  const handle = api.prewarmHostCandidate(session, params, deps);
  assert.ok(handle);
  let warm;
  for (let i = 0; i < 200; i += 1) {
    warm = api.peekHostCandidate(session, params, deps);
    if (warm !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(warm, 'prewarm must become ready');
  assert.deepEqual(warm.diaryVerdict, { worthy: true, kind: 'dev', reason: 'T2 真实工程增量' });
  assert.match(warm.prepared.request.summaryText, /模型摘要正文/);

  const spec = { type: 'tool-call', id: 'diary-t2-tail', name: 'dailynote_write', arguments: '{}' };
  session.append('assistant/message', { turn: 1, step: 15, message: assistant(llm, [spec]), stream: [], usage: {} }, { surfaceOp: 'append' });
  session.append('tool/call', { turn: 1, step: 15, callId: 'diary-t2-tail', name: 'dailynote_write', arguments: '{}' });
  const diarySeq = session.append('tool/result', { turn: 1, step: 15, message: llm.createToolResultMessage({ callId: 'diary-t2-tail', content: [{ type: 'text', text: 'ok' }], isError: false }) }, { surfaceOp: 'append' }).seq;
  const result = await api.compactWithSummary({ ...deps, idleMaintenance: true }, session, params);
  assert.equal(result.receipt.status, 'committed');
  assert.equal(calls, 1, 'idle must reuse the warm T2 result, not recompute');
  assert.ok(session.surface.nodes.includes(diarySeq), 'tail diary result must survive idle compaction');
  assert.ok(!session.surface.nodes.includes(candidate.sourceSeqs[0]), 'candidate span must be replaced');
  assert.match(JSON.stringify(session.deriveMessages()), /模型摘要正文/);
});

test('pressure notice append never replaces a diary-nudge notice', async () => {
  const { installContextRuntime } = await import('../dsh-project-forge-rust/lib/context-runtime.js');
  const panel = (await import('../dsh-project-forge-rust/lib/context-panel.cjs')).default;
  const engineLookup = (await import('../dsh-project-forge-rust/lib/context-engine.cjs')).default;
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session('pressure-diary-isolation');
  const oldPressure = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-context-notice' }, content: [{ type: 'text', text: '旧压力提示' }] }), { surfaceOp: 'append' }).seq;
  const diary = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-context-notice', form: 'diary-nudge', tier: 'T2', operationId: 'op-diary', diaryKind: 'dev' }, content: [{ type: 'text', text: '<system-reminder>日记</system-reminder>' }] }), { surfaceOp: 'append' }).seq;
  const tidy = {
    active: () => false, view: () => ({ phase: 'idle', generation: 1 }), observe() {}, start() {},
    blocksEngineering: () => false, committed() {}, gateRefused() {}, continuation: () => false, allowsTool: () => true,
  };
  const service = {
    setPressure() {}, automaticOf: () => tidy, pendingSummaries: () => [], deliverSummary() {},
    noGainOf: () => undefined, pinnedSeqsOf: () => [], handle: () => ({ candidates: () => ({ candidates: [] }) }),
  };
  const fakeMod = {
    getSharedPanelService: () => service,
    readPressure: () => ({ state: 'known', value: { requestTokens: 500000, effectiveBudgetTokens: 1000000, profile: 'root', routeKey: 'fixture/offline' } }),
    unavailable: (reason) => ({ state: 'unavailable', reason }),
    workBudget: () => ({ autoTidy: 900000 }),
    capacityVerdict: () => ({ stage: 'prefer-tidy', reason: '测试压力提示' }),
    reachedTargetHigh: () => false,
    resolveCompactParams: () => ({}),
    compactWithSummary: async () => undefined,
    prewarmHostCandidate: () => undefined,
    formatDiaryNudgeText: (verdict, tier) => `<system-reminder>${tier}:${verdict.reason}</system-reminder>`,
    cleanupCompressionExchange: () => false,
  };
  const oldLoad = panel.loadPluginModule;
  const oldResolve = engineLookup.resolveContextEngine;
  panel.loadPluginModule = async () => fakeMod;
  engineLookup.resolveContextEngine = () => ({ info: { configured: true }, engine: {} });
  const hooks = new Map();
  let disposer;
  const env = {
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposer = dispose; },
    on: (key, value) => hooks.set(key, value),
    logger: { warn() {} },
    get: (key) => key === 'tokenMeter'
      ? { measure: () => ({ totalTokens: 500000 }), estimateMessage: () => 10 }
      : key === 'llm'
        ? { resolveModelInfo: async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 1000 }) }
        : key === 'sessions'
          ? { flush: async () => true }
          : undefined,
  };
  session.requestHeader = () => ({ config: { provider: 'fixture', model: 'offline', maxTokens: 1000 } });
  const agent = { ctx: env, session };
  const bridge = {};
  try {
    installContextRuntime(env, null, bridge);
    const decision = { kind: 'enter', messages: [] };
    const out = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => decision);
    const pressureNotices = out.messages.filter((message) => message.source?.kind === 'forge-context-notice' && message.source?.form !== 'diary-nudge');
    assert.ok(pressureNotices.length > 0, 'new pressure notice must enter out.messages');
    assert.match(pressureNotices.at(-1).content[0].text, /测试压力提示/, 'new pressure notice must carry the current pressure verdict');
    assert.ok(!out.messages.some((message) => message.source?.form === 'diary-nudge'), 'diary nudge must not be re-emitted');
    assert.ok(session.surface.nodes.includes(diary), 'diary nudge must stay on the surface');
    assert.ok(session.surface.nodes.includes(oldPressure), 'old pressure notice must stay append-only on the surface');
    const events = session.snapshotEvents();
    assert.ok(!events.some((event) => event.data?.source?.kind === 'forge-context-retired'), 'append-only pressure must not emit a retired placeholder');
    assert.ok(!events.some((event) => event.surfaceOp && typeof event.surfaceOp === 'object' && event.surfaceOp.op === 'replace'), 'append-only pressure must not replace any surface node');
  } finally {
    panel.loadPluginModule = oldLoad;
    engineLookup.resolveContextEngine = oldResolve;
    hooks.get('agent/disposed')?.({ agent });
    disposer?.();
  }
});

test('T1 held fold survives 1-for-1 in-place plugin retirements (memo, task-context, notice) with zero extra LLM calls', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-diary-hold-retire-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session('t1-hold-retire');
  const hooks = new Map();
  let noteCalls = 0;
  const logPath = join(dir, 't1-hold-retire.jsonl');
  api.attachLiveFold(
    { on: (key, value) => hooks.set(key, value) },
    api.resolveLiveFoldOptions({
      enabled: true, mode: 'commit', minBellyTokens: 100, logPath,
      stageNote: { enabled: true, route: { provider: 'fixture', model: 'note' }, timeoutMs: 3000 },
    }, ''),
    {
      sessions: { flush: async () => true },
      noteRuntime: {
        async *stream() {
          noteCalls += 1;
          yield { type: 'text-delta', text: '1. 落点：阶段已完成。\n2. 改动与验证：完成修复。\n3. 保留决策：无。\n4. 剩余待办：无。\n【日记检视】worthy: yes | kind: dev | reason: 值得记录的工程节点' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      },
    },
  );
  const emit = emitInto(session, hooks);
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '修复两阶段 Hold 退休竞态' }] }), true);
  // Step 1: start task and receive live plugin snapshots inside the stage belly.
  const startArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'start', taskId: 43, projectId: 'pze98' });
  emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'st', name: 'project_forge', arguments: startArgs }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'st', name: 'project_forge', arguments: startArgs });
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 43, status: 'doing' }], forgeEvent: { type: 'forge/task-boundary', data: { projectId: 'pze98', taskId: 43, activationId: 'act-1' } } });
  const startRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'st', content: [{ type: 'text', text: 'started' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 1 });
  emit('step/start', { turn: 1, step: 2 });
  const taskCtxSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'forge-task-context', version: 1 }, content: [{ type: 'text', text: '[工程接力状态] #43' }] }), true);
  const memoSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'memo-recall', form: 'boundary-snapshot', version: 1, boundaryKey: 'forge:pze98:43:act-1' }, content: [{ type: 'text', text: '[被动记忆召回] 历史快照' }] }), true);
  const noticeSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'forge-context-notice' }, content: [{ type: 'text', text: '上下文计量 30%' }] }), true);
  const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 43, projectId: 'pze98' });
  emit('assistant/message', { turn: 1, step: 2, message: assistant(llm, [{ type: 'tool-call', id: 'cl', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 2, callId: 'cl', name: 'project_forge', arguments: closeArgs });
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 43, status: 'done' }], forgeEvent: { type: 'forge/task-boundary', data: { projectId: 'pze98', taskId: 43, activationId: '' } } });
  const closeRes = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'cl', content: [{ type: 'text', text: 'evidence '.repeat(500) + '\n操作回执：22222222-2222-4222-8222-222222222222 · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 2 });

  // Pre-step holds the fold (before downstream plugins retire their live snapshots).
  const out = await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
  assert.ok(out.messages.some((m) => m.source?.form === 'diary-nudge'), 'worthy stage must hold and nudge');
  assert.ok(session.surface.nodes.includes(closeRes), 'held stage must remain on surface until idle');

  // Downstream plugins now retire all three snapshots 1-for-1 in place during the same turn!
  const retiredTaskCtx = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-task-context-retired', version: 1 }, content: [{ type: 'text', text: '·' }] }), { surfaceOp: { op: 'replace', startSeq: taskCtxSeq, endSeq: taskCtxSeq }, sourceEventSeqs: [taskCtxSeq] }).seq;
  const retiredMemo = session.append('user/message', llm.createUserMessage({ source: { kind: 'memo-recall-retired', form: 'retired' }, content: [{ type: 'text', text: '·' }] }), { surfaceOp: { op: 'replace', startSeq: memoSeq, endSeq: memoSeq }, sourceEventSeqs: [memoSeq] }).seq;
  const retiredNotice = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-context-retired' }, content: [{ type: 'text', text: '上下文计量提示已更新。' }] }), { surfaceOp: { op: 'replace', startSeq: noticeSeq, endSeq: noticeSeq }, sourceEventSeqs: [noticeSeq] }).seq;

  // Agent writes the diary in the next step, then turn ends.
  const dSpec = { type: 'tool-call', id: 'd1', name: 'dailynote_write', arguments: '{}' };
  emit('assistant/message', { turn: 1, step: 3, message: assistant(llm, [dSpec]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 3, callId: 'd1', name: 'dailynote_write', arguments: '{}' });
  const diarySeq = emit('tool/result', { turn: 1, step: 3, message: llm.createToolResultMessage({ callId: 'd1', content: [{ type: 'text', text: '日记已写入' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 3 });
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

  await hooks.get('agent/status')({
    status: 'idle',
    agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) },
  });
  assert.equal(noteCalls, 1, 'idle-held must reuse pre-synthesized summary without re-running sidecar LLM');
  assert.ok(!session.surface.nodes.includes(startRes), 'rebased held fold must commit original start');
  assert.ok(!session.surface.nodes.includes(closeRes), 'rebased held fold must commit original close');
  assert.ok(!session.surface.nodes.includes(retiredTaskCtx), 'rebased held fold must fold retired task-context');
  assert.ok(!session.surface.nodes.includes(retiredMemo), 'rebased held fold must fold retired memo');
  assert.ok(!session.surface.nodes.includes(retiredNotice), 'rebased held fold must fold retired notice');
  assert.ok(session.surface.nodes.includes(diarySeq), 'tail diary write must survive rebased idle-held commit');
  const logs = (await readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(logs.some((r) => r.decision === 'commit' && r.window === 'idle-held'));
  assert.ok(!logs.some((r) => r.reason === 'SPAN_SHADOWED'));
});

test('T1 held fold evicts permanent SPAN_SHADOWED and PROTECTED_RANGE conflicts without infinite idle retries', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-diary-hold-evict-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const note = '1. 落点：完成。\n2. 改动与验证：完成。\n3. 保留决策：无。\n4. 剩余待办：无。\n【日记检视】worthy: yes | kind: dev | reason: 关键改动';

  // Case A: non-retirement replace shadows the held span (e.g. external compaction).
  {
    const { session, hooks, emit, resultSeq } = await mountT1(api, Session, llm, { id: 'evict-shadow', dir, note });
    const firstSeq = session.surface.nodes.at(-2);
    session.append('user/message', llm.createUserMessage({ source: { kind: 'compact-checkpoint', compactionId: 'ext-1' }, content: [{ type: 'text', text: '外部压缩块' }] }), { surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: resultSeq }, sourceEventSeqs: [firstSeq, resultSeq] });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    const runIdle = () => hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    await runIdle();
    const afterFirst = (await readFile(join(dir, 'evict-shadow.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    const deferCount1 = afterFirst.filter((r) => r.decision === 'defer' && r.reason === 'SPAN_SHADOWED').length;
    assert.equal(deferCount1, 1, 'must record SPAN_SHADOWED once');
    await runIdle();
    const afterSecond = (await readFile(join(dir, 'evict-shadow.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(afterSecond.length, afterFirst.length, 'second idle must not retry an evicted shadowed hold');
  }

  // Case B: user pins a node inside the held span before idle (throws PROTECTED_RANGE inside submit).
  {
    const { session, hooks, emit, resultSeq } = await mountT1(api, Session, llm, { id: 'evict-pin', dir, note });
    session.append('todo/write', { todos: [], forgeContextPins: { pinned: [{ seq: resultSeq, purpose: 'keep verbatim', pinnedAt: Date.now() }], revision: 1 } });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    const runIdle = () => hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    await runIdle();
    const afterFirst = (await readFile(join(dir, 'evict-pin.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(afterFirst.filter((r) => r.decision === 'defer' && r.reason === 'PROTECTED_RANGE').length, 1, 'must record PROTECTED_RANGE once');
    await runIdle();
    const afterSecond = (await readFile(join(dir, 'evict-pin.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(afterSecond.length, afterFirst.length, 'second idle must not retry an evicted pinned hold');
  }
});

test('T2 prewarm diary verdict and idle commit survive 1-for-1 in-place notice retirement', async () => {
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session('t2-retire-rebase');
  session.append('turn/start', { turn: 1 });
  session.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '最新边界：保留真实用户约束' }] }), { surfaceOp: 'append' });
  let noticeSeq = -1;
  for (let i = 0; i < 14; i += 1) {
    if (i === 5) {
      noticeSeq = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-context-notice' }, content: [{ type: 'text', text: '上下文已达 30%' }] }), { surfaceOp: 'append' }).seq;
    }
    session.append('assistant/message', {
      turn: 1, step: i + 1,
      message: assistant(llm, [{ type: 'text', text: `第 ${i} 步调研结果 ` + '证据细节 '.repeat(120) }]),
      stream: [], usage: {},
    }, { surfaceOp: 'append' });
  }
  session.append('step/end', { turn: 1, step: 14 });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const candidate = api.listCandidates(session).candidates[0];
  assert.ok(candidate && candidate.sourceSeqs.includes(noticeSeq));
  const params = api.resolveCompactParams(session, { candidateId: candidate.candidateId, operationId: 't2-retire-idle' });
  const t2Options = { ...api.readT2DraftOptions('absent'), enabled: true, provider: 'fixture', model: 'fixture-t2', timeoutMs: 5000 };
  let calls = 0;
  const deps = {
    sessions: { flush: async () => true },
    t2Options,
    noteRuntime: {
      async *stream() {
        calls += 1;
        yield { type: 'text-delta', text: 'T2 模型摘要正文。\n【日记检视】worthy: yes | kind: dev | reason: T2 退休重映射验证' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
  };
  api.prewarmHostCandidate(session, params, deps);
  let warm;
  for (let i = 0; i < 200; i += 1) {
    warm = api.peekHostCandidate(session, params, deps);
    if (warm !== undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(warm, 'prewarm must settle');
  // Retire the pressure notice inside the candidate 1-for-1 in place, and append a tail diary write.
  const retiredNotice = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-context-retired' }, content: [{ type: 'text', text: '上下文计量提示已更新。' }] }), { surfaceOp: { op: 'replace', startSeq: noticeSeq, endSeq: noticeSeq }, sourceEventSeqs: [noticeSeq] }).seq;
  const spec = { type: 'tool-call', id: 'd2', name: 'dailynote_write', arguments: '{}' };
  session.append('assistant/message', { turn: 1, step: 15, message: assistant(llm, [spec]), stream: [], usage: {} }, { surfaceOp: 'append' });
  session.append('tool/call', { turn: 1, step: 15, callId: 'd2', name: 'dailynote_write', arguments: '{}' });
  const diarySeq = session.append('tool/result', { turn: 1, step: 15, message: llm.createToolResultMessage({ callId: 'd2', content: [{ type: 'text', text: 'ok' }], isError: false }) }, { surfaceOp: 'append' }).seq;

  const peekAfterRetire = api.peekHostCandidate(session, params, deps);
  assert.ok(peekAfterRetire, 'peekHostCandidate must still resolve after 1-for-1 notice retirement');
  assert.deepEqual(peekAfterRetire.diaryVerdict, { worthy: true, kind: 'dev', reason: 'T2 退休重映射验证' });
  assert.ok(peekAfterRetire.seqs.includes(retiredNotice));

  const result = await api.compactWithSummary({ ...deps, idleMaintenance: true }, session, params);
  assert.equal(result.receipt.status, 'committed');
  assert.equal(calls, 1, 'idle commit must reuse the rebased warm T2 synthesis without recomputing');
  assert.ok(!session.surface.nodes.includes(retiredNotice), 'retired notice must be folded by rebased T2 commit');
  assert.ok(session.surface.nodes.includes(diarySeq), 'tail diary write must survive');
});

test('StageMarks preserves prior belly across non-substantive continuation ("继续") but resets on substantive user prompt', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-stage-continue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');

  // Case A: Turn 1 belly -> user "继续" -> Turn 2 closes stage. Both segments fold; "继续" stays verbatim.
  {
    const session = new Session('stage-continue-keep');
    const hooks = new Map();
    api.attachLiveFold(
      { on: (key, value) => hooks.set(key, value) },
      api.resolveLiveFoldOptions({
        enabled: true, mode: 'commit', minBellyTokens: 100, maxFoldsPerIdle: 1,
        logPath: join(dir, 'keep.jsonl'), stageNote: { enabled: false },
      }, ''),
      { sessions: { flush: async () => true } },
    );
    const emit = emitInto(session, hooks);
    emit('turn/start', { turn: 1 });
    emit('step/start', { turn: 1, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请帮我完成大型重构任务' }] }), true);
    const readArgs = JSON.stringify({ command: 'ReadCode', path: 'a.ts' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'r1', name: 'forge_read', arguments: readArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'r1', name: 'forge_read', arguments: readArgs });
    const turn1Res = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'r1', content: [{ type: 'text', text: 'turn1-work '.repeat(400) }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 1 });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

    emit('turn/start', { turn: 2 });
    emit('step/start', { turn: 2, step: 1 });
    const contUser = emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] }), true);
    const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 1, projectId: 'p' });
    emit('assistant/message', { turn: 2, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c2', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 2, step: 1, callId: 'c2', name: 'project_forge', arguments: closeArgs });
    const turn2Res = emit('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: 'turn2-work '.repeat(400) + '\n操作回执：33333333-3333-4333-8333-333333333333 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 2, step: 1 });

    // Pre-step must NOT starve Turn 2 tail fold behind Turn 1 priorSegment when maxFoldsPerIdle=1!
    await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    assert.ok(!session.surface.nodes.includes(turn2Res), 'Turn 2 tail segment must fold in pre-step');
    assert.ok(session.surface.nodes.includes(turn1Res), 'Turn 1 prior segment waits for idle');
    assert.ok(session.surface.nodes.includes(contUser), '"继续" user message must remain untouched');

    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });
    await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    assert.ok(!session.surface.nodes.includes(turn1Res), 'Turn 1 prior segment must fold at idle');
    assert.ok(session.surface.nodes.includes(contUser), '"继续" user message must still remain verbatim on surface');
  }

  // Case B: Substantive user prompt resets stage; unrelated Turn 1 belly is NEVER folded by Turn 2 task close.
  {
    const session = new Session('stage-substantive-reset');
    const hooks = new Map();
    api.attachLiveFold(
      { on: (key, value) => hooks.set(key, value) },
      api.resolveLiveFoldOptions({
        enabled: true, mode: 'commit', minBellyTokens: 100,
        logPath: join(dir, 'reset.jsonl'), stageNote: { enabled: false },
      }, ''),
      { sessions: { flush: async () => true } },
    );
    const emit = emitInto(session, hooks);
    emit('turn/start', { turn: 1 });
    emit('step/start', { turn: 1, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '先帮我读一下旧日志' }] }), true);
    const readArgs = JSON.stringify({ command: 'ReadCode', path: 'old.log' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'r1', name: 'forge_read', arguments: readArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'r1', name: 'forge_read', arguments: readArgs });
    const turn1Res = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'r1', content: [{ type: 'text', text: 'unrelated '.repeat(400) }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 1 });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

    emit('turn/start', { turn: 2 });
    emit('step/start', { turn: 2, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '换个任务，请修改登录接口的超时逻辑' }] }), true);
    const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 2, projectId: 'p' });
    emit('assistant/message', { turn: 2, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c2', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 2, step: 1, callId: 'c2', name: 'project_forge', arguments: closeArgs });
    const turn2Res = emit('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: 'task2 '.repeat(400) + '\n操作回执：44444444-4444-4444-8444-444444444444 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 2, step: 1 });
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } });

    await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    assert.ok(!session.surface.nodes.includes(turn2Res), 'Turn 2 stage must fold');
    assert.ok(session.surface.nodes.includes(turn1Res), 'unrelated Turn 1 belly before substantive prompt must stay untouched');
  }
});

test('forge-crew and dsh-rewind are derived (non-protected) and fold cleanly with T1 belly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-crew-rewind-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');

  const session = new Session('crew-rewind-derived');
  const hooks = new Map();
  api.attachLiveFold(
    { on: (key, value) => hooks.set(key, value) },
    api.resolveLiveFoldOptions({
      enabled: true, mode: 'commit', minBellyTokens: 100, maxFoldsPerIdle: 1,
      logPath: join(dir, 'crew.jsonl'), stageNote: { enabled: false },
    }, ''),
    { sessions: { flush: async () => true } },
  );
  const emit = emitInto(session, hooks);
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '并行派单完成重构' }] }), true);
  const editArgs = JSON.stringify({ command: 'EditCode', path: 'src/a.ts' });
  emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'e1', name: 'forge_edit', arguments: editArgs }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'e1', name: 'forge_edit', arguments: editArgs });
  const editRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'e1', content: [{ type: 'text', text: 'large-edit-belly '.repeat(500) }], isError: false }) }, true);
  const rewindSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'dsh-rewind' }, content: [] }), true);
  const crewSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'forge-crew' }, content: [{ type: 'text', text: '[CREW:DONE] {"worker":"w1","summary":"done"}' }] }), true);
  const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 1, projectId: 'p' });
  emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c1', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'project_forge', arguments: closeArgs });
  const closeRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: '操作回执：55555555-5555-4555-8555-555555555555 · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 1 });

  const protBefore = api.computeProtection(session, api.readContextSnapshot(session));
  assert.equal(protBefore.entries.find((e) => e.reasons.includes('unknown-source')), undefined, 'forge-crew and dsh-rewind must not be classified as unknown-source');

  await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
  assert.ok(!session.surface.nodes.includes(editRes), 'pre-crew belly must fold in the same pre-step T1');
  assert.ok(!session.surface.nodes.includes(rewindSeq), 'dsh-rewind must not block T1 or remain as unknown-source');
  assert.ok(!session.surface.nodes.includes(crewSeq), 'forge-crew notice must fold with closed stage belly');
  assert.ok(!session.surface.nodes.includes(closeRes), 'stage closure must fold together');
});

test('mid-stage protected agent-instructions splits T1 into tail(pre-step) + prior(idle) without dropping prior belly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-mid-protected-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');

  // Case A: Both prior belly and tail after agent-instructions exceed minBellyTokens.
  {
    const session = new Session('mid-protected-both');
    const hooks = new Map();
    api.attachLiveFold(
      { on: (key, value) => hooks.set(key, value) },
      api.resolveLiveFoldOptions({
        enabled: true, mode: 'commit', minBellyTokens: 100, maxFoldsPerIdle: 1,
        logPath: join(dir, 'both.jsonl'), stageNote: { enabled: false },
      }, ''),
      { sessions: { flush: async () => true } },
    );
    const emit = emitInto(session, hooks);
    emit('turn/start', { turn: 1 });
    emit('step/start', { turn: 1, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '更新 AGENTS.md 和提示词工作流' }] }), true);
    const editArgs = JSON.stringify({ command: 'EditCode', path: 'AGENTS.md' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'e1', name: 'forge_edit', arguments: editArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'e1', name: 'forge_edit', arguments: editArgs });
    const priorRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'e1', content: [{ type: 'text', text: 'agents-edit-belly '.repeat(500) }], isError: false }) }, true);
    const instrSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'Updated AGENTS.md instructions' }] }), true);
    const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'advance', taskId: 1, projectId: 'p' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c1', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'project_forge', arguments: closeArgs });
    const tailRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'tail-summary '.repeat(200) + '\n操作回执：66666666-6666-4666-8666-666666666666 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 1 });

    await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    assert.ok(!session.surface.nodes.includes(tailRes), 'tail segment after agent-instructions folds in pre-step');
    assert.ok(session.surface.nodes.includes(instrSeq), 'agent-instructions must remain protected on surface');
    assert.ok(session.surface.nodes.includes(priorRes), 'prior segment waits safely for idle');

    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    assert.ok(!session.surface.nodes.includes(priorRes), 'prior segment before agent-instructions MUST fold at idle');
    assert.ok(session.surface.nodes.includes(instrSeq), 'agent-instructions still stays verbatim after idle fold');
  }

  // Case B: Tiny tail after agent-instructions (< minBellyTokens) must NOT drop the large prior belly!
  {
    const session = new Session('mid-protected-tiny-tail');
    const hooks = new Map();
    api.attachLiveFold(
      { on: (key, value) => hooks.set(key, value) },
      api.resolveLiveFoldOptions({
        enabled: true, mode: 'commit', minBellyTokens: 200, maxFoldsPerIdle: 1,
        logPath: join(dir, 'tiny.jsonl'), stageNote: { enabled: false },
      }, ''),
      { sessions: { flush: async () => true } },
    );
    const emit = emitInto(session, hooks);
    emit('turn/start', { turn: 1 });
    emit('step/start', { turn: 1, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '改 AGENTS.md 后短回执收单' }] }), true);
    const editArgs = JSON.stringify({ command: 'EditCode', path: 'AGENTS.md' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'e1', name: 'forge_edit', arguments: editArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'e1', name: 'forge_edit', arguments: editArgs });
    const priorRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'e1', content: [{ type: 'text', text: 'huge-prior-belly '.repeat(600) }], isError: false }) }, true);
    const instrSeq = emit('user/message', llm.createUserMessage({ source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'Updated AGENTS.md' }] }), true);
    const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 1, projectId: 'p' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c1', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true);
    emit('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'project_forge', arguments: closeArgs });
    const tinyTailRes = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'ok\n操作回执：77777777-7777-4777-8777-777777777777 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 1 });

    await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    assert.ok(session.surface.nodes.includes(tinyTailRes), 'tiny tail (< minBellyTokens) is skipped');
    assert.ok(session.surface.nodes.includes(priorRes), 'prior belly is queued for idle, NOT discarded');

    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
    await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
    assert.ok(!session.surface.nodes.includes(priorRes), 'large prior belly folds at idle even when tail was too small');
    assert.ok(session.surface.nodes.includes(instrSeq), 'agent-instructions remains protected');
  }
});

test('Same-turn consecutive advance + mid-task abort/steer + idle-held commit never drops active task T1 belly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'v2-same-turn-advance-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const api = await import('./dist/index.mjs');
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');

  const noteWorthy = '1. 落点：阶段已闭合。\n2. 改动与验证：完成。\n3. 保留决策：无。\n4. 剩余待办：无。\n【日记检视】worthy: yes | kind: dev | reason: 值得记录阶段里程碑';
  const session = new Session('same-turn-advance-abort');
  const hooks = new Map();
  api.attachLiveFold(
    { on: (key, value) => hooks.set(key, value) },
    api.resolveLiveFoldOptions({
      enabled: true, mode: 'commit', minBellyTokens: 100, maxFoldsPerIdle: 3, diaryHold: true,
      logPath: join(dir, 'advance-abort.jsonl'),
      stageNote: { enabled: true, diary: true, route: { provider: 'mock', model: 'sidecar' } },
    }, ''),
    {
      sessions: { flush: async () => true },
      noteRuntime: noteRuntime(noteWorthy),
    },
  );
  const emit = emitInto(session, hooks);

  // Turn 1: Task #1 advances -> held by diary-nudge; Task #2 advances in SAME turn -> commits immediately in pre-step!
  // Then Task #3 starts in Turn 1 -> Turn 1 is aborted by user steer -> idle commits held Task #1 without wiping Task #3!
  emit('turn/start', { turn: 1 });
  emit('step/start', { turn: 1, step: 1 });
  emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '连续推进三个任务' }] }), true);
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pxwpq' }, forgeTasks: [{ id: 1, status: 'doing' }, { id: 2, status: 'pending' }, { id: 3, status: 'pending' }] });

  const adv1Args = JSON.stringify({ command: 'TaskAction', taskAction: 'advance', taskId: 1, projectId: 'pxwpq' });
  emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'a1', name: 'project_forge', arguments: adv1Args }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 1, callId: 'a1', name: 'project_forge', arguments: adv1Args });
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pxwpq' }, forgeTasks: [{ id: 1, status: 'done' }, { id: 2, status: 'doing' }, { id: 3, status: 'pending' }] });
  const t1Res = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'a1', content: [{ type: 'text', text: 'task1-belly '.repeat(400) + '\n操作回执：11111111-1111-4111-8111-111111111111 · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 1 });

  // Pre-step after Task #1 advance: Task #1 is held by diary-nudge
  await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
  assert.ok(session.surface.nodes.includes(t1Res), 'Task #1 is held by first diary-nudge in Turn 1');

  // Step 2 in SAME Turn 1: Task #2 advances without writing a diary -> MUST commit immediately in pre-step!
  emit('step/start', { turn: 1, step: 2 });
  const adv2Args = JSON.stringify({ command: 'TaskAction', taskAction: 'advance', taskId: 2, projectId: 'pxwpq' });
  emit('assistant/message', { turn: 1, step: 2, message: assistant(llm, [{ type: 'tool-call', id: 'a2', name: 'project_forge', arguments: adv2Args }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 2, callId: 'a2', name: 'project_forge', arguments: adv2Args });
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pxwpq' }, forgeTasks: [{ id: 1, status: 'done' }, { id: 2, status: 'done' }, { id: 3, status: 'doing' }] });
  const t2Res = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'a2', content: [{ type: 'text', text: 'task2-belly '.repeat(400) + '\n操作回执：22222222-2222-4222-8222-222222222222 · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 2 });

  await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
  assert.ok(!session.surface.nodes.includes(t2Res), 'Task #2 MUST commit immediately in pre-step when Task #1 is already held!');

  // Step 3 in SAME Turn 1: Task #3 starts doing work, then user interrupts/aborts Turn 1!
  emit('step/start', { turn: 1, step: 3 });
  const edit3Args = JSON.stringify({ command: 'EditCode', path: 'c.ts' });
  emit('assistant/message', { turn: 1, step: 3, message: assistant(llm, [{ type: 'tool-call', id: 'e3', name: 'forge_edit', arguments: edit3Args }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 1, step: 3, callId: 'e3', name: 'forge_edit', arguments: edit3Args });
  const t3Part1Res = emit('tool/result', { turn: 1, step: 3, message: llm.createToolResultMessage({ callId: 'e3', content: [{ type: 'text', text: 'task3-part1-belly '.repeat(400) }], isError: false }) }, true);
  emit('step/end', { turn: 1, step: 3 });
  emit('turn/end', { turn: 1, reason: { kind: 'aborted' } });

  // Idle after Turn 1 abort commits held Task #1 (appending compact-checkpoint for Task #1), which MUST NOT wipe Task #3's t3Part1Res!
  await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  assert.ok(!session.surface.nodes.includes(t1Res), 'Held Task #1 commits at idle-held');
  assert.ok(session.surface.nodes.includes(t3Part1Res), 'Task #3 part 1 remains on surface while Task #3 is still doing');

  // Turn 2: user steers Task #3 ("不可以用我的测试哦，写完打包一下"), and Task #3 completes!
  emit('turn/start', { turn: 2 });
  emit('step/start', { turn: 2, step: 1 });
  const steerUser = emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '不可以用我的测试哦，写完把压缩插件和网关都打包一下' }] }), true);
  const comp3Args = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 3, projectId: 'pxwpq' });
  emit('assistant/message', { turn: 2, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c3', name: 'project_forge', arguments: comp3Args }]), stream: [], usage: {} }, true);
  emit('tool/call', { turn: 2, step: 1, callId: 'c3', name: 'project_forge', arguments: comp3Args });
  emit('todo/write', { forge: true, forgeMirror: { projectId: 'pxwpq' }, forgeTasks: [{ id: 1, status: 'done' }, { id: 2, status: 'done' }, { id: 3, status: 'done' }] });
  const t3Part2Res = emit('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId: 'c3', content: [{ type: 'text', text: 'task3-part2-belly '.repeat(400) + '\n操作回执：33333333-3333-4333-8333-333333333333 · committed' }], isError: false }) }, true);
  emit('step/end', { turn: 2, step: 1 });
  emit('turn/end', { turn: 2, reason: { kind: 'completed' } });

  // Run idle twice (first folds part2/held, second folds cross-turn part1): BOTH t3Part1Res and t3Part2Res MUST fold!
  await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  await hooks.get('agent/status')({ status: 'idle', agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) } });
  assert.ok(!session.surface.nodes.includes(t3Part1Res), 'Task #3 pre-abort Turn 1 segment MUST fold via T1:cross when Task #3 completes!');
  assert.ok(!session.surface.nodes.includes(t3Part2Res), 'Task #3 Turn 2 segment MUST fold when Task #3 completes!');
  assert.ok(session.surface.nodes.includes(steerUser), 'User steering prompt stays protected on surface');
});
