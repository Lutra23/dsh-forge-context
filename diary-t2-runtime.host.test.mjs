import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';

const seam = (name) => import('./kernel-session-compat.mjs').then((m) => m.loadKernelModule(name));
// A single event-loop turn is enough for queue()'s microtasks. Waiting less
// than the old 250ms poll interval proves the watcher is synchronous in pre-step.
const settle = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
};

async function runT2Case(stage) {
  const { installContextRuntime } = await import('../dsh-project-forge-rust/lib/context-runtime.js');
  const panel = (await import('../dsh-project-forge-rust/lib/context-panel.cjs')).default;
  const engineLookup = (await import('../dsh-project-forge-rust/lib/context-engine.cjs')).default;
  const adapters = (await import('../dsh-project-forge-rust/lib/host-tools.cjs')).default;
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session(`t2-runtime-${stage}`);
  session.append('turn/start', { turn: 1 });
  session.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '待压缩历史' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 10; i += 1) {
    session.append('assistant/message', {
      turn: 1, step: i + 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: 'history '.repeat(200) }] }), source: { kind: 'model', provider: 'fixture', model: 'offline' } },
      stream: [], usage: {},
    }, { surfaceOp: 'append' });
  }
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  session.requestHeader = () => ({ config: { provider: 'fixture', model: 'offline', maxTokens: 1000 } });

  const tidy = {
    active: () => false, view: () => ({ phase: 'idle', generation: 1 }), observe() {}, start() {},
    blocksEngineering: () => false, committed() {}, gateRefused() {}, continuation: () => false, allowsTool: () => true,
  };
  const candidate = { candidateId: 'candidate-t2' };
  const service = {
    setPressure() {}, automaticOf: () => tidy, pendingSummaries: () => [], deliverSummary() {},
    noGainOf: () => undefined, pinnedSeqsOf: () => [],
    handle: () => ({ candidates: () => ({ candidates: [candidate] }) }),
  };
  let capturedIdle = false;
  let compactCalls = 0;
  let peekCalls = 0;
  const fakeMod = {
    getSharedPanelService: () => service,
    readPressure: () => ({ state: 'known', value: { requestTokens: 500000, effectiveBudgetTokens: stage === 'capacity' ? 400000 : 1000000, profile: 'root', routeKey: 'fixture/offline' } }),
    unavailable: (reason) => ({ state: 'unavailable', reason }),
    workBudget: () => ({ autoTidy: 100000 }),
    capacityVerdict: () => ({ stage, reason: stage === 'capacity' ? '容量紧急' : '测试压力' }),
    reachedTargetHigh: () => false,
    resolveCompactParams: (_session, params) => ({ ...params, sourceSeqs: [1, 2] }),
    compactWithSummary: async (deps) => { compactCalls += 1; capturedIdle = deps.idleMaintenance === true; return { receipt: { status: 'committed' } }; },
    prewarmHostCandidate: () => ({ state: 'pending' }),
    peekHostCandidate: () => { peekCalls += 1; return { diaryVerdict: { worthy: true, kind: 'dev', reason: 'T2 运行时真实增量' } }; },
    formatDiaryNudgeText: (verdict, tier) => `<system-reminder>${tier}:${verdict.reason}</system-reminder>`,
    cleanupCompressionExchange: () => false,
  };
  const oldLoad = panel.loadPluginModule, oldHandle = panel.handle;
  const oldResolve = engineLookup.resolveContextEngine;
  const oldRuntime = adapters.noteRuntimeOf;
  panel.loadPluginModule = async () => fakeMod;
  panel.handle = () => ({ candidates: () => ({ candidates: [candidate] }) });
  engineLookup.resolveContextEngine = () => ({ info: { configured: true }, engine: {} });
  adapters.noteRuntimeOf = async () => ({ async *stream() { yield { type: 'text-delta', text: 'unused' }; } });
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
  const idle = deferred(), idleDone = deferred();
  const agent = {
    ctx: env, session,
    whenIdle: () => idle.promise,
    runMaintenance: async (fn) => {
      try { await fn(new AbortController().signal); idleDone.resolve(); }
      catch (error) { idleDone.reject(error); }
    },
  };
  const bridge = {};
  try {
    installContextRuntime(env, null, bridge);
    const decision = { kind: 'enter', messages: [] };
    const first = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => decision);
    assert.equal(first.kind, 'enter');
    await settle();
    const second = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => decision);
    const nudges = second.messages.filter((message) => message.source?.kind === 'forge-context-notice' && message.source?.form === 'diary-nudge');
    assert.ok(peekCalls >= 1, 'pre-step must synchronously peek the per-session diary watcher');
    if (stage === 'capacity') {
      assert.equal(nudges.length, 0, 'capacity emergency must never emit a diary nudge');
    } else {
      assert.equal(nudges.length, 1);
      assert.equal(nudges[0].source.tier, 'T2');
      assert.equal(nudges[0].source.diaryKind, 'dev');
      assert.match(nudges[0].content[0].text, /T2.*T2 运行时真实增量/);
    }
    idle.resolve();
    await Promise.race([idleDone.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('idle maintenance timeout')), 3000))]);
    assert.equal(capturedIdle, true, 'idle maintenance must call compactWithSummary with idleMaintenance');
    assert.ok(compactCalls >= 1);
  } finally {
    panel.loadPluginModule = oldLoad;
    panel.handle = oldHandle;
    engineLookup.resolveContextEngine = oldResolve;
    adapters.noteRuntimeOf = oldRuntime;
    hooks.get('agent/disposed')?.({ agent });
    disposer?.();
  }
}

test('T2 prewarm readiness injects a diary nudge and idle maintenance consumes it', async () => {
  await runT2Case('prefer-tidy');
});

test('T2 capacity emergency never emits a diary nudge but still compacts at idle', async () => {
  await runT2Case('capacity');
});

// 多轮 idle 夹具：每轮 whenIdle 发一张新票、runMaintenance 用该票结算，逐轮驱动 Hold 跨回合测试。
async function mountT2Hold() {
  const { installContextRuntime } = await import('../dsh-project-forge-rust/lib/context-runtime.js');
  const panel = (await import('../dsh-project-forge-rust/lib/context-panel.cjs')).default;
  const engineLookup = (await import('../dsh-project-forge-rust/lib/context-engine.cjs')).default;
  const adapters = (await import('../dsh-project-forge-rust/lib/host-tools.cjs')).default;
  const { Session } = await seam('dsh-session');
  const llm = await seam('dsh-llm');
  const session = new Session('t2-diary-hold');
  session.append('turn/start', { turn: 1 });
  session.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '待压缩历史' }] }), { surfaceOp: 'append' });
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  session.requestHeader = () => ({ config: { provider: 'fixture', model: 'offline', maxTokens: 1000 } });
  const tidy = {
    active: () => false, view: () => ({ phase: 'idle', generation: 1 }), observe() {}, start() {},
    blocksEngineering: () => false, committed() {}, gateRefused() {}, continuation: () => false, allowsTool: () => true,
  };
  const candidate = { candidateId: 'candidate-t2' };
  const service = {
    setPressure() {}, automaticOf: () => tidy, pendingSummaries: () => [], deliverSummary() {},
    noGainOf: () => undefined, pinnedSeqsOf: () => [], handle: () => ({ candidates: () => ({ candidates: [candidate] }) }),
  };
  const state = { ready: false, requestTokens: 500000, compactCalls: 0, lastWindowTokens: null };
  const fakeMod = {
    getSharedPanelService: () => service,
    readPressure: (input) => {
      state.lastWindowTokens = input?.windowTokens ?? null;
      return { state: 'known', value: { requestTokens: state.requestTokens, windowTokens: state.lastWindowTokens, effectiveBudgetTokens: state.lastWindowTokens ?? 1000000, profile: 'root', routeKey: 'fixture/offline' } };
    },
    unavailable: (reason) => ({ state: 'unavailable', reason }),
    workBudget: () => ({ autoTidy: 100000 }),
    capacityVerdict: () => ({ stage: 'prefer-tidy', reason: '测试压力' }),
    reachedTargetHigh: () => false,
    resolveCompactParams: (_session, params) => ({ ...params, sourceSeqs: [1, 2] }),
    compactWithSummary: async () => { state.compactCalls += 1; return { receipt: { status: 'committed' } }; },
    prewarmHostCandidate: () => ({ state: 'pending' }),
    peekHostCandidate: () => (state.ready ? { diaryVerdict: { worthy: true, kind: 'dev', reason: 'T2 运行时真实增量' } } : undefined),
    formatDiaryNudgeText: (verdict, tier) => `<system-reminder>${tier}:${verdict.reason}</system-reminder>`,
    cleanupCompressionExchange: () => false,
  };
  const oldLoad = panel.loadPluginModule, oldHandle = panel.handle;
  const oldResolve = engineLookup.resolveContextEngine;
  const oldRuntime = adapters.noteRuntimeOf;
  panel.loadPluginModule = async () => fakeMod;
  panel.handle = () => ({ candidates: () => ({ candidates: [candidate] }) });
  engineLookup.resolveContextEngine = () => ({ info: { configured: true }, engine: {} });
  adapters.noteRuntimeOf = async () => ({ async *stream() { yield { type: 'text-delta', text: 'unused' }; } });
  const hooks = new Map();
  let disposer;
  const env = {
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposer = dispose; },
    on: (key, value) => hooks.set(key, value),
    logger: { warn() {} },
    get: (key) => key === 'tokenMeter'
      ? { measure: () => ({ totalTokens: state.requestTokens }), estimateMessage: () => 10 }
      : key === 'llm'
        ? { resolveModelInfo: async () => ({ context: { contextWindow: 1000000 }, defaultMaxTokens: 1000 }) }
        : key === 'sessions'
          ? { flush: async () => true }
          : undefined,
  };
  const rounds = [];
  const agent = {
    ctx: env, session,
    whenIdle: () => { const round = { idle: deferred(), done: deferred() }; rounds.push(round); return round.idle.promise; },
    runMaintenance: async (fn) => {
      const round = rounds.at(-1);
      try { await fn(new AbortController().signal); round.done.resolve(); }
      catch (error) { round.done.reject(error); }
    },
  };
  installContextRuntime(env, null, {});
  let idleCount = 0;
  const preStep = async () => {
    const out = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    await settle();
    return out;
  };
  const idle = async () => {
    // queue() 的 whenIdle 在若干微任务之后才登记；等到这一轮的票出现再放行，避免抢跑。
    for (let i = 0; rounds.length <= idleCount && i < 200; i += 1) await settle();
    const round = rounds[idleCount];
    idleCount += 1;
    round.idle.resolve();
    await Promise.race([round.done.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('idle maintenance timeout')), 3000))]);
  };
  const emitDiaryResult = (callId, text) => {
    const call = session.append('tool/call', { turn: 2, step: 1, callId, name: 'dailynote_write', arguments: '{}' });
    hooks.get('session/event')(session, call);
    const result = session.append('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId, content: [{ type: 'text', text }], isError: false }) }, { surfaceOp: 'append' });
    hooks.get('session/event')(session, result);
  };
  const dispose = () => {
    hooks.get('agent/disposed')?.({ agent });
    disposer?.();
    panel.loadPluginModule = oldLoad; panel.handle = oldHandle;
    engineLookup.resolveContextEngine = oldResolve; adapters.noteRuntimeOf = oldRuntime;
  };
  return { agent, session, state, hooks, preStep, idle, emitDiaryResult, dispose };
}

test('CONTEXT_WINDOW_EXCEEDED (400) learns true window cap from error message and queues force=true compaction bypassing diary hold', async () => {
  const h = await mountT2Hold();
  try {
    await h.preStep();
    assert.equal(h.state.lastWindowTokens, 1_000_000, 'initial window uses declared 1M');
    // Simulate upstream 400 CONTEXT_WINDOW_EXCEEDED while requestTokens is below 1M autoTidy and diary watcher is still pending
    h.state.requestTokens = 50_000;
    const onError = h.hooks.get('agent/request-error');
    assert.equal(typeof onError, 'function', 'context-runtime must register agent/request-error listener');
    await onError(
      {
        agent: h.agent,
        failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'This model maximum context length is 131072 tokens, however you requested 140000 tokens' },
        signal: new AbortController().signal,
      },
      async () => 'next-ok',
    );
    await h.idle();
    assert.equal(h.state.lastWindowTokens, 131_072, 'measureContext must clamp windowTokens to learned 131072 cap');
    assert.equal(h.state.compactCalls, 1, 'force=true emergency maintenance must bypass diary hold and compact immediately');
  } finally { h.dispose(); }
});

test('T2 diary Hold: a prewarm still pending at idle holds compaction once; the next pre-step delivers the nudge and the following idle compacts', async () => {
  const h = await mountT2Hold();
  try {
    const first = await h.preStep();
    assert.ok(!first.messages.some((m) => m.source?.form === 'diary-nudge'), 'pending prewarm cannot nudge yet');
    await h.idle();
    assert.equal(h.state.compactCalls, 0, 'idle must hold T2 while the diary watcher is still open');
    h.state.ready = true;
    const second = await h.preStep();
    assert.ok(second.messages.some((m) => m.source?.form === 'diary-nudge'), 'the held watcher must nudge on the next pre-step');
    await h.idle();
    assert.equal(h.state.compactCalls, 1, 'the idle after the nudge must compact');
  } finally { h.dispose(); }
});

test('T2 diary Hold holds at most once per session: a watcher still pending at the second idle is retired and compaction proceeds', async () => {
  const h = await mountT2Hold();
  try {
    await h.preStep();
    await h.idle();
    assert.equal(h.state.compactCalls, 0, 'first idle holds');
    const second = await h.preStep();
    assert.ok(!second.messages.some((m) => m.source?.form === 'diary-nudge'), 'still-pending prewarm cannot nudge');
    await h.idle();
    assert.equal(h.state.compactCalls, 1, 'second idle must not hold again');
  } finally { h.dispose(); }
});

test('a dailynote_write rejected by the VCP whitelist (normal text, isError:false) must not clear the T2 diary watcher; a ✓ receipt must', async () => {
  const cases = [
    ['**拒绝**: 目录「Nova」不在写白名单（溟月的开发、溟月的直觉、溟月）。改配置 writeFolders 或换目录。', true],
    ['✓ 日记已写入: 溟月的开发/2026-12-02-fixture.txt [索引queued]', false],
  ];
  for (const [text, expectNudge] of cases) {
    const h = await mountT2Hold();
    try {
      await h.preStep();
      h.emitDiaryResult('diary-write', text);
      h.state.ready = true;
      h.state.requestTokens = 50_000; // 低于 autoTidy：不再 queue()，第二拍只 peek 原有 watcher
      const second = await h.preStep();
      assert.equal(second.messages.some((m) => m.source?.form === 'diary-nudge'), expectNudge, `nudge expectation for ${JSON.stringify(text.slice(0, 10))}`);
    } finally { h.dispose(); }
  }
});
