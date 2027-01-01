import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const seam = (name) => import('./kernel-session-compat.mjs').then((m) => m.loadKernelModule(name));
const emitInto = (session, hooks) => (type, data, surface = false) => {
  const event = session.append(type, data, surface ? { surfaceOp: 'append' } : {});
  hooks.get('session/event')?.(session, event);
  return event.seq;
};
const assistant = (llm, content) => ({
  ...llm.createAssistantMessage({ content }),
  source: { kind: 'model', provider: 'fixture', model: 'offline' },
});
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('hardening 1: goal/tool-goal are derived (foldable) and forge-parent-binding is instruction (not unknown-source)', async () => {
  const [{ Session }, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const session = new Session('hardening-protection');
  session.append('system/message', llm.createSystemMessage({ content: [{ type: 'text', text: 'sys' }] }), { surfaceOp: 'append' });
  const parentSeq = session.append('user/message', llm.createUserMessage({ source: { kind: 'forge-parent-binding', version: 2 }, content: [{ type: 'text', text: '冻结母单' }] }), { surfaceOp: 'append' }).seq;
  const goalSeq = session.append('user/message', llm.createUserMessage({ source: { kind: 'goal', round: 1 }, content: [{ type: 'text', text: '<goal_round>继续' }] }), { surfaceOp: 'append' }).seq;
  const toolGoalSeq = session.append('user/message', llm.createUserMessage({ source: { kind: 'tool-goal', form: 'notice' }, content: [{ type: 'text', text: '<goal_complete>' }] }), { surfaceOp: 'append' }).seq;
  // Pad tail so earlier nodes fall outside the 8-node recent-tail window.
  for (let i = 0; i < 10; i += 1) {
    session.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: `pad-${i}` }] }), { surfaceOp: 'append' });
  }

  const protection = api.computeProtection(session, api.readContextSnapshot(session), {});
  const bySeq = new Map(protection.entries.map((e) => [e.seq, e.reasons]));
  assert.deepEqual(bySeq.get(parentSeq), ['instruction'], 'forge-parent-binding must be instruction, not unknown-source');
  assert.equal(bySeq.get(goalSeq), undefined, 'goal must be unprotected (derived)');
  assert.equal(bySeq.get(toolGoalSeq), undefined, 'tool-goal must be unprotected (derived)');
});

test('hardening 2: estimateContentTokens skips historical reasoning and caps inline Base64 images at fixed budget', async () => {
  const api = await import('./dist/index.mjs');
  const hugeThinking = '推理链路'.repeat(20_000);
  const hugeBase64 = 'A'.repeat(200_000);
  const onlyReasoning = api.estimateContentTokens([{ type: 'reasoning', text: hugeThinking }, { type: 'thinking', text: hugeThinking }]);
  assert.equal(onlyReasoning, 0, 'reasoning/thinking blocks must contribute 0 tokens');

  const imgOnly = api.estimateContentTokens([{ type: 'image', mediaType: 'image/png', data: `data:image/png;base64,${hugeBase64}` }]);
  assert.equal(imgOnly, api.IMAGE_TOKEN_ESTIMATE, 'inline Base64 image must use fixed IMAGE_TOKEN_ESTIMATE instead of JSON.stringify');

  const mixed = api.estimateContentTokens([
    { type: 'reasoning', text: hugeThinking },
    { type: 'text', text: 'hello world' },
    { type: 'image', url: `data:image/jpeg;base64,${hugeBase64}` },
  ]);
  assert.ok(mixed >= api.IMAGE_TOKEN_ESTIMATE && mixed < api.IMAGE_TOKEN_ESTIMATE + 50, `unexpected mixed estimate: ${mixed}`);
});

test('hardening 3: StageMarks preserves prior belly across substantive user follow-up while a Forge task is active', async () => {
  const [{ Session }, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const session = new Session('hardening-stagemarks-active');
  const marks = new api.StageMarks();
  const push = (type, data, surface = false) => {
    const ev = session.append(type, data, surface ? { surfaceOp: 'append' } : {});
    return { seq: ev.seq, mark: marks.observe(ev, false) };
  };

  // Start turn 1 with an active Forge task (#7 doing).
  push('turn/start', { turn: 1 });
  push('step/start', { turn: 1, step: 1 });
  push('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '开始改造压缩插件' }] }), true);
  push('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 7, status: 'doing' }] });
  const call1Seq = push('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c1', name: 'forge_query', arguments: '{}' }]), stream: [], usage: {} }, true).seq;
  const res1Seq = push('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'c1', content: [{ type: 'text', text: 'probe '.repeat(400) }], isError: false }) }, true).seq;
  push('step/end', { turn: 1, step: 1 });
  push('turn/end', { turn: 1, reason: { kind: 'completed' } });

  // Turn 2: user asks a SUBSTANTIVE follow-up while task #7 is still doing!
  push('turn/start', { turn: 2 });
  push('step/start', { turn: 2, step: 1 });
  push('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '顺便把路由熔断冷却也一起补上，要求3次失败后冷却5分钟' }] }), true);
  const closeArgs = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 7, projectId: 'pze98' });
  const call2Seq = push('assistant/message', { turn: 2, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'c2', name: 'project_forge', arguments: closeArgs }]), stream: [], usage: {} }, true).seq;
  push('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 7, status: 'done' }] });
  const res2Seq = push('tool/result', { turn: 2, step: 1, message: llm.createToolResultMessage({ callId: 'c2', content: [{ type: 'text', text: '操作回执：aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa · committed' }], isError: false }) }, true).seq;

  assert.equal(marks.queue.length, 2, 'active task must preserve turn-1 belly in priorSegments and emit both segments on close');
  assert.deepEqual(marks.queue[0], { turn: null, first: call1Seq, last: res1Seq });
  assert.deepEqual(marks.queue[1], { turn: 2, first: call2Seq, last: res2Seq });
});

test('hardening 4: live-options defaults maxFoldsPerIdle=3, parses fallbackRoute, and live-fold evicts permanent bad head marks without stalling healthy ones', async () => {
  const [{ Session }, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const defaults = api.resolveLiveFoldOptions({
    enabled: true,
    mode: 'commit',
    stageNote: {
      enabled: true,
      route: { provider: 'p1', model: 'm1' },
      fallbackRoute: { provider: 'p2', model: 'm2' },
    },
  }, '');
  assert.equal(defaults.maxFoldsPerIdle, 3, 'default maxFoldsPerIdle must be 3');
  assert.deepEqual(defaults.stageNote.fallbackRoute, { provider: 'p2', model: 'm2' });

  const dir = await mkdtemp(join(tmpdir(), 'forge-hardening-4-'));
  try {
    const logPath = join(dir, 'livefold.jsonl');
    const session = new Session('hardening-bad-head');
    const hooks = new Map();
    api.attachLiveFold(
      { on: (key, value) => hooks.set(key, value) },
      api.resolveLiveFoldOptions({ enabled: true, mode: 'commit', minBellyTokens: 10, logPath, stageNote: { enabled: false } }, ''),
      { sessions: { flush: async () => true } },
    );
    const emit = emitInto(session, hooks);
    emit('turn/start', { turn: 1 });
    emit('step/start', { turn: 1, step: 1 });
    emit('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '测试坏队头驱逐' }] }), true);
    emit('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 1, status: 'doing' }, { id: 2, status: 'pending' }] });

    // Segment A: ultra-short belly (passes minBellyTokens=10, but summary > sourceTokens -> guaranteed NO_GAIN).
    const c1Args = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 1, projectId: 'pze98' });
    emit('assistant/message', { turn: 1, step: 1, message: assistant(llm, [{ type: 'tool-call', id: 'bad1', name: 'project_forge', arguments: c1Args }]), stream: [], usage: {} }, true);
    emit('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 1, status: 'done' }, { id: 2, status: 'doing' }] });
    const badResSeq = emit('tool/result', { turn: 1, step: 1, message: llm.createToolResultMessage({ callId: 'bad1', content: [{ type: 'text', text: 'ok\n操作回执：11111111-1111-4111-8111-111111111111 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 1 });

    // Segment B: large healthy belly (> 2000 tokens -> cleanly passes NO_GAIN).
    emit('step/start', { turn: 1, step: 2 });
    const c2Args = JSON.stringify({ command: 'TaskAction', taskAction: 'complete', taskId: 2, projectId: 'pze98' });
    emit('assistant/message', { turn: 1, step: 2, message: assistant(llm, [{ type: 'tool-call', id: 'ok2', name: 'project_forge', arguments: c2Args }]), stream: [], usage: {} }, true);
    emit('todo/write', { forge: true, forgeMirror: { projectId: 'pze98' }, forgeTasks: [{ id: 1, status: 'done' }, { id: 2, status: 'done' }] });
    const goodResSeq = emit('tool/result', { turn: 1, step: 2, message: llm.createToolResultMessage({ callId: 'ok2', content: [{ type: 'text', text: 'healthy stage payload '.repeat(600) + '\n操作回执：22222222-2222-4222-8222-222222222222 · committed' }], isError: false }) }, true);
    emit('step/end', { turn: 1, step: 2 });
    emit('turn/end', { turn: 1, reason: { kind: 'completed' } });

    await hooks.get('agent/status')({
      status: 'idle',
      agent: { session, runMaintenance: async (fn) => fn(new AbortController().signal) },
    });

    assert.ok(!session.surface.nodes.includes(goodResSeq), 'healthy second mark must fold even when head mark failed with NO_GAIN');
    assert.ok(session.surface.nodes.includes(badResSeq), 'NO_GAIN mark stays untouched on surface');
    const lines = (await readFile(logPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((r) => r.decision === 'defer' && r.reason === 'NO_GAIN'), 'bad head mark must be deferred & evicted with NO_GAIN');
    assert.ok(lines.some((r) => r.decision === 'commit' && r.reason === 'committed'), 'healthy mark must commit in the same idle sweep');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hardening 5: RouteBreaker cools down failing Sidecar/T2 route after 3 errors, supports half-open recovery and fallbackRoute failover', async () => {
  const api = await import('./dist/index.mjs');
  let clock = 1_000_000;
  const breaker = new api.RouteBreaker({ threshold: 3, cooldownMs: 300_000, now: () => clock });

  // 5A: Sidecar StageNoteService opens after 3 stream errors, skips 4th call (0 network), recovers after cooldown.
  let sidecarCalls = 0;
  let shouldFail = true;
  const service = new api.StageNoteService(
    {
      async *stream() {
        sidecarCalls += 1;
        if (shouldFail) throw Object.assign(new Error('upstream down'), { code: 'SERVER', status: 502 });
        yield { type: 'text-delta', text: '1. 落点：已恢复。\n2. 改动与验证：完成。\n3. 保留决策：无。\n4. 剩余待办：无。' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    },
    { enabled: true, timeoutMs: 3000, maxInputChars: 100_000, maxOutputTokens: 512, maxNoteChars: 1600 },
    breaker,
  );
  const route = { provider: 'broken-p', model: 'broken-m' };
  for (let i = 1; i <= 3; i += 1) {
    const r = await service.summarize({ sessionId: 's1', stageKey: `k${i}`, sourceHash: `h${i}`, route, ledger: `L${i}`, transcript: '' });
    assert.equal(r.kind, 'fallback');
    assert.equal(r.reason, 'stream-error');
  }
  assert.equal(sidecarCalls, 3);

  // 4th call during cooldown: ZERO network calls, returns route-cooldown -> ROUTE_COOLDOWN.
  const cooled = await service.summarize({ sessionId: 's1', stageKey: 'k4', sourceHash: 'h4', route, ledger: 'L4', transcript: '' });
  assert.equal(sidecarCalls, 3, 'cooled-down route must not invoke runtime.stream');
  assert.equal(cooled.kind, 'fallback');
  assert.equal(cooled.reason, 'route-cooldown');
  assert.equal(api.reasonDiagnostic(cooled.reason, 'review', route).code, 'ROUTE_COOLDOWN');

  // Advance past cooldown -> half-open probe succeeds and closes breaker.
  clock += 300_001;
  shouldFail = false;
  const recovered = await service.summarize({ sessionId: 's1', stageKey: 'k5', sourceHash: 'h5', route, ledger: 'L5', transcript: '' });
  assert.equal(sidecarCalls, 4);
  assert.equal(recovered.kind, 'model');
  assert.equal(breaker.stateOf(route).open, false);

  // 5B: fallbackRoute automatic failover on primary error for both Sidecar and T2, plus readT2DraftOptions parsing.
  const fbBreaker = new api.RouteBreaker({ threshold: 3, cooldownMs: 300_000, now: () => clock });
  const calledModels = [];
  const fbRuntime = {
    async *stream(opts) {
      calledModels.push(`${opts.provider}/${opts.model}`);
      if (opts.model === 'dead-m') throw new Error('dead primary');
      yield { type: 'text-delta', text: '备用路由合成成功摘要，保留全部关键决策与下一步。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const t2Res = await api.draftWithModelDetailed(
    fbRuntime,
    {
      enabled: true,
      provider: 'p1',
      model: 'dead-m',
      fallbackRoute: { provider: 'p2', model: 'healthy-m' },
      reasoningEffort: undefined,
      timeoutMs: 3000,
      maxOutputTokens: 1024,
      maxInputChars: 50_000,
    },
    { sessionId: 's2', text: '一些需要压缩的对话记录' },
    fbBreaker,
  );
  assert.deepEqual(calledModels, ['p1/dead-m', 'p2/healthy-m'], 'T2 must immediately fail over to fallbackRoute');
  assert.ok(t2Res.text?.includes('备用路由合成成功'));
  assert.equal(fbBreaker.stateOf({ provider: 'p1', model: 'dead-m' }).failures, 1);
  assert.equal(fbBreaker.stateOf({ provider: 'p2', model: 'healthy-m' }).failures, 0);

  // readT2DraftOptions parses fallbackRoute from JSON file.
  const dir = await mkdtemp(join(tmpdir(), 'forge-hardening-5-'));
  try {
    const cfgPath = join(dir, 'cfg.json');
    await writeFile(cfgPath, JSON.stringify({
      t2: { enabled: true, route: { provider: 'a', model: 'b' }, fallbackRoute: { provider: 'c', model: 'd' } },
    }), 'utf8');
    const parsed = api.readT2DraftOptions(cfgPath);
    assert.deepEqual(parsed.fallbackRoute, { provider: 'c', model: 'd' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('hardening 6: context-runtime queue() skips a permanently bad candidate and still compacts the next healthy candidate', async () => {
  const [{ Session }, llm, contextRuntime, contextPanel, contextEngine] = await Promise.all([
    seam('dsh-session'),
    seam('dsh-llm'),
    import('../dsh-project-forge-rust/lib/context-runtime.js'),
    import('../dsh-project-forge-rust/lib/context-panel.cjs').then((m) => m.default),
    import('../dsh-project-forge-rust/lib/context-engine.cjs').then((m) => m.default),
  ]);

  const origLoad = contextPanel.loadPluginModule;
  const origResolve = contextEngine.resolveContextEngine;
  const attempted = [];
  let committedSecond = false;
  let requestTokens = 380_000;
  try {
    const session = new Session('hardening-t2-skip');
    session.append('system/message', llm.createSystemMessage({ content: [{ type: 'text', text: 'sys' }] }), { surfaceOp: 'append' });
    session.requestHeader = () => ({ config: { provider: 'fixture', model: 'offline', maxTokens: 4096 } });

    const tidy = {
      active: () => false,
      blocksEngineering: () => false,
      view: () => ({ phase: 'idle', generation: 0, reason: '' }),
      observe: () => {},
      start: () => {},
      committed: () => {},
      allowsTool: () => true,
      gateRefused: () => {},
    };
    const service = {
      setPressure: () => {},
      automaticOf: () => tidy,
      pendingSummaries: () => [],
      deliverSummary: () => {},
      noGainOf: () => ({ remember: () => {}, forget: () => {} }),
      pinnedSeqsOf: () => [],
      handle: () => ({
        candidates: () => ({
          candidates: [
            { candidateId: 'T2:bad-1', snapshotId: 'snap', sourceSeqs: [1, 2] },
            { candidateId: 'T2:good-2', snapshotId: 'snap', sourceSeqs: [3, 4] },
          ],
        }),
      }),
    };
    const fakeMod = {
      getSharedPanelService: () => service,
      readPressure: () => ({
        state: 'known',
        value: { requestTokens, effectiveBudgetTokens: 950_000, profile: 'root', routeKey: 'fixture/offline' },
      }),
      unavailable: (reason) => ({ state: 'unavailable', reason }),
      workBudget: () => ({ autoTidy: 350_000, targetHigh: 200_000 }),
      capacityVerdict: () => ({ stage: 'auto-tidy', reason: '自动整理' }),
      reachedTargetHigh: (b, t) => t <= b.targetHigh,
      resolveCompactParams: (_session, params) => ({ ...params, sourceSeqs: params.candidateId === 'T2:bad-1' ? [1, 2] : [3, 4] }),
      prewarmHostCandidate: () => {},
      peekHostCandidate: () => undefined,
      cleanupCompressionExchange: () => false,
      compactWithSummary: async (_deps, _session, params) => {
        attempted.push(params.candidateId);
        if (params.candidateId === 'T2:bad-1') {
          return { receipt: { status: 'refused', durability: 'none', operationId: params.operationId, error: { code: 'PROTECTED_RANGE', message: 'protected' } } };
        }
        committedSecond = true;
        requestTokens = 180_000;
        return { receipt: { status: 'committed', durability: 'confirmed', operationId: params.operationId } };
      },
    };
    contextPanel.loadPluginModule = async () => fakeMod;
    contextEngine.resolveContextEngine = () => ({ engine: {}, info: { configured: true } });

    const hooks = new Map();
    const services = new Map([
      ['tokenMeter', { measure: () => ({ totalTokens: requestTokens, baseline: { kind: 'usage' } }) }],
      ['llm', { resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 }, defaultMaxTokens: 4096 }) }],
      ['sessions', { flush: async () => true }],
    ]);
    const ctx = {
      root: {},
      logger: { info: () => {}, warn: () => {} },
      get: (name) => services.get(name),
      effect: () => () => {},
      on: (name, fn) => hooks.set(name, fn),
    };
    contextRuntime.installContextRuntime(ctx, () => null, {});

    let releaseIdle;
    const idleGate = new Promise((resolve) => { releaseIdle = resolve; });
    let maintenanceDone;
    const maintenanceFinished = new Promise((resolve) => { maintenanceDone = resolve; });
    const agent = {
      session,
      ctx,
      whenIdle: () => idleGate,
      runMaintenance: async (fn) => {
        try {
          await fn(new AbortController().signal);
        } finally {
          maintenanceDone();
        }
      },
    };

    const preStep = hooks.get('agent/pre-step');
    await preStep({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }));
    await settle();
    releaseIdle();
    await maintenanceFinished;

    assert.deepEqual(attempted, ['T2:bad-1', 'T2:good-2'], 'queue() must skip PROTECTED_RANGE bad candidate and proceed to next candidate');
    assert.equal(committedSecond, true, 'second healthy candidate must commit');
  } finally {
    contextPanel.loadPluginModule = origLoad;
    contextEngine.resolveContextEngine = origResolve;
  }
});

test('hardening 7: AutoTidy exempts SPAN_SHADOWED/STALE_SNAPSHOT as zero-write and releaseSession disposes liveTidies cleanly', async () => {
  const api = await import('./dist/index.mjs');
  const service = api.createPanelService();
  const sessionId = 'hardening-7-session';
  const tidy = service.automaticOf(sessionId);
  tidy.observe({
    state: 'known',
    value: { source: 'test', routeKey: 'p/m', windowTokens: 1_000_000, requestTokens: 360_000, measuredAt: new Date().toISOString() },
  });
  assert.equal(tidy.start(false), true);
  assert.equal(tidy.active(), true);
  assert.equal(api.isModelCompactionActive(), true);

  // 3x SPAN_SHADOWED + 2x STALE_SNAPSHOT must NOT charge failures or pause engineering writes.
  tidy.failed('shadowed 1', { code: 'SPAN_SHADOWED' });
  tidy.failed('stale 1', { code: 'STALE_SNAPSHOT' });
  tidy.failed('shadowed 2', { code: 'SPAN_SHADOWED' });
  tidy.failed('stale 2', { code: 'STALE_SNAPSHOT' });
  tidy.failed('shadowed 3', { code: 'SPAN_SHADOWED' });
  const v = tidy.view();
  assert.equal(v.phase, 'active', 'SPAN_SHADOWED/STALE_SNAPSHOT must not pause AutoTidy');
  assert.equal(v.failures, 0, 'zero-write snapshot refusals must not charge failure budget');
  assert.equal(v.refusals, 5);

  // Remember a no-gain entry & pending summary request, then releaseSession must dispose everything.
  service.noGainOf(sessionId).remember(sessionId, 'T2:cand-1');
  service.requestSummary(sessionId);
  assert.equal(service.pendingSummaries(sessionId).length, 1);
  service.releaseSession(sessionId);
  assert.equal(tidy.active(), false, 'dispose() must reset active state');
  assert.equal(api.isModelCompactionActive(), false, 'disposed AutoTidy must be removed from liveTidies');
  assert.equal(service.pendingSummaries(sessionId).length, 0);
  assert.equal(service.noGainOf(sessionId).recalls(sessionId, 'T2:cand-1'), false, 'releaseSession must clear NoGainMemory');
  service.releaseSession(sessionId);
});

test('hardening 8: exchange-cleanup parses JSON-string arguments, PanelService flags/demotes previouslyNoGain, and listCandidates trims unbalanced spans', async () => {
  const [{ Session }, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);

  // 8A: cleanupCompressionExchange with JSON-string arguments injects ## 压后热上下文.
  const s1 = new Session('hardening-8-cleanup');
  s1.append('system/message', llm.createSystemMessage({ content: [{ type: 'text', text: 'sys' }] }), { surfaceOp: 'append' });
  s1.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '改一下 foo.ts' }] }), { surfaceOp: 'append' });
  s1.append('assistant/message', {
    turn: 1, step: 1,
    message: assistant(llm, [{ type: 'tool-call', id: 'ed1', name: 'forge_edit', arguments: JSON.stringify({ command: 'EditCode', path: 'src/foo.ts', projectId: 'pze98', todo: 47 }) }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' });
  s1.append('tool/result', {
    turn: 1, step: 1,
    message: llm.createToolResultMessage({ callId: 'ed1', content: [{ type: 'text', text: '## EditCode · 已写入\n- 坐标：@pze98 · #47' }], isError: false }),
  }, { surfaceOp: 'append' });
  // Compact call with JSON STRING arguments (real session log format)
  const compactCallSeq = s1.append('assistant/message', {
    turn: 1, step: 2,
    message: assistant(llm, [{ type: 'tool-call', id: 'cmp1', name: 'forge_context', arguments: JSON.stringify({ action: 'compact', candidateId: 'T2:x' }) }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' }).seq;
  const compactResSeq = s1.append('tool/result', {
    turn: 1, step: 2,
    message: llm.createToolResultMessage({
      callId: 'cmp1',
      content: [{ type: 'text', text: JSON.stringify({ receipt: { operationId: 'op-str-1', status: 'committed', durability: 'confirmed' } }) }],
      isError: false,
    }),
  }, { surfaceOp: 'append' }).seq;
  api.queueCompressionCleanup(s1, 'cmp1');
  const cleaned = api.cleanupCompressionExchange(s1, 'cmp1', compactResSeq);
  assert.equal(cleaned, true, 'cleanupCompressionExchange must accept JSON-string arguments');
  assert.ok(!s1.surface.nodes.includes(compactCallSeq) && !s1.surface.nodes.includes(compactResSeq), 'compact call+result must be retired');
  const retiredNode = s1.eventAt(s1.surface.nodes.at(-1));
  assert.match(retiredNode.data.content[0].text, /op-str-1/);
  assert.match(retiredNode.data.content[0].text, /压后热上下文/);
  assert.match(retiredNode.data.content[0].text, /src\/foo\.ts/);

  // 8B: listCandidates trims unbalanced protected-split span inward + PanelService flags/demotes previouslyNoGain.
  const s2 = new Session('hardening-8-cands');
  s2.append('system/message', llm.createSystemMessage({ content: [{ type: 'text', text: 'sys' }] }), { surfaceOp: 'append' });
  s2.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮任务' }] }), { surfaceOp: 'append' });
  // Balanced pair 1 inside span A
  const pair1Call = s2.append('assistant/message', {
    turn: 1, step: 1,
    message: assistant(llm, [{ type: 'tool-call', id: 'b1', name: 'forge_read', arguments: '{}' }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' }).seq;
  const pair1Res = s2.append('tool/result', {
    turn: 1, step: 1,
    message: llm.createToolResultMessage({ callId: 'b1', content: [{ type: 'text', text: 'big payload '.repeat(200) }], isError: false }),
  }, { surfaceOp: 'append' }).seq;
  // Unbalanced call whose result sits AFTER a protected agent-instructions node
  const splitCall = s2.append('assistant/message', {
    turn: 1, step: 2,
    message: assistant(llm, [{ type: 'tool-call', id: 'split1', name: 'forge_read', arguments: '{}' }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' }).seq;
  s2.append('user/message', llm.createUserMessage({ source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: 'pinned-like instruction' }] }), { surfaceOp: 'append' });
  s2.append('tool/result', {
    turn: 1, step: 2,
    message: llm.createToolResultMessage({ callId: 'split1', content: [{ type: 'text', text: 'split result' }], isError: false }),
  }, { surfaceOp: 'append' });
  // Second clean span B
  s2.append('assistant/message', {
    turn: 1, step: 3,
    message: assistant(llm, [{ type: 'tool-call', id: 'b2', name: 'forge_read', arguments: '{}' }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' });
  s2.append('tool/result', {
    turn: 1, step: 3,
    message: llm.createToolResultMessage({ callId: 'b2', content: [{ type: 'text', text: 'small payload '.repeat(40) }], isError: false }),
  }, { surfaceOp: 'append' });
  // Latest user + tail padding
  s2.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前最新指令' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 9; i += 1) {
    s2.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: `tail-${i}` }] }), { surfaceOp: 'append' });
  }

  const listed = api.listCandidates(s2);
  const trimmedCand = listed.candidates.find((c) => c.sourceSeqs.includes(pair1Call) && c.sourceSeqs.includes(pair1Res));
  assert.ok(trimmedCand, 'inward balance trimming must rescue balanced prefix before split tool-call');
  assert.ok(!trimmedCand.sourceSeqs.includes(splitCall), 'trimmed candidate must exclude the split tool-call');

  const panel = api.createPanelService();
  const initialCands = panel.handle(s2).candidates().candidates;
  assert.ok(initialCands.length >= 2, 'need at least 2 candidates to verify no-gain demotion');
  const topId = initialCands[0].candidateId;
  panel.noGainOf(s2.id).remember(s2.id, topId);
  const reranked = panel.handle(s2).candidates().candidates;
  assert.notEqual(reranked[0].candidateId, topId, 'fresh candidate must rank ahead of previouslyNoGain candidate');
  const demoted = reranked.find((c) => c.candidateId === topId);
  assert.equal(demoted.previouslyNoGain, true, 'remembered NO_GAIN candidate must carry previouslyNoGain: true');
  assert.equal(reranked[0].previouslyNoGain, undefined, 'fresh candidate must omit previouslyNoGain');
  panel.releaseSession(s2.id);
});

test('hardening 9: compactWithSummary under idleMaintenance rebases instead of STALE_SNAPSHOT on benign tail append during T2 draft', async () => {
  const [{ Session }, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const s = new Session('hardening-9-tail-append');
  s.append('system/message', llm.createSystemMessage({ content: [{ type: 'text', text: 'sys' }] }), { surfaceOp: 'append' });
  s.append('turn/start', { turn: 1 });
  s.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '旧回合指令' }] }), { surfaceOp: 'append' });
  s.append('assistant/message', {
    turn: 1, step: 1,
    message: assistant(llm, [{ type: 'tool-call', id: 'q1', name: 'forge_read', arguments: '{}' }]),
    stream: [], usage: {},
  }, { surfaceOp: 'append' });
  s.append('tool/result', {
    turn: 1, step: 1,
    message: llm.createToolResultMessage({ callId: 'q1', content: [{ type: 'text', text: 'verbose output '.repeat(500) }], isError: false }),
  }, { surfaceOp: 'append' });
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
  s.append('turn/start', { turn: 2 });
  s.append('user/message', llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '当前用户指令' }] }), { surfaceOp: 'append' });
  for (let i = 0; i < 8; i += 1) {
    s.append('user/message', llm.createUserMessage({ source: { kind: 'runtime-context' }, content: [{ type: 'text', text: `pad-${i}` }] }), { surfaceOp: 'append' });
  }
  s.append('turn/end', { turn: 2, reason: { kind: 'completed' } });

  const cands = api.listCandidates(s).candidates;
  assert.equal(cands.length, 1);
  const params = api.resolveCompactParams(s, { candidateId: cands[0].candidateId, operationId: 'idle-tail-ok' });

  // Simulate a benign tail append arriving WHILE the T2 draft model is streaming.
  const noteRuntime = {
    async *stream() {
      s.append('user/message', llm.createUserMessage({ source: { kind: 'time-context' }, content: [{ type: 'text', text: 'tick during synthesis' }] }), { surfaceOp: 'append' });
      yield { type: 'text-delta', text: '已完成旧回合探针并定位结论；下一步继续处理当前指令。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const t2Options = {
    enabled: true, provider: 'fixture', model: 'luna-t2',
    reasoningEffort: undefined, timeoutMs: 5000, maxOutputTokens: 1024, maxInputChars: 50_000,
  };
  const outcome = await api.compactWithSummary(
    { idleMaintenance: true, sessions: { flush: async () => true }, noteRuntime, t2Options },
    s,
    params,
  );
  assert.equal(outcome.receipt.status, 'committed', 'idleMaintenance T2 draft must survive benign tail append');
  assert.equal(outcome.receipt.durability, 'confirmed');
  const summaryEv = s.eventAt(Number(outcome.summaryBlock.blockId.slice(3)));
  assert.match(summaryEv.data.summary[0].text, /已完成旧回合探针并定位结论/);
});

