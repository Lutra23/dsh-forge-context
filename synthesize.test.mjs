import test from 'node:test';
import assert from 'node:assert/strict';

const load = () => import('./dist/index.mjs');
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function fixture(api) {
  const session = { id: 'synthesize-fixture', surface: { nodes: [11, 12, 13] } };
  const snapshotId = api.surfaceHashOf(session);
  const stage = {
    tier: 'T2',
    facts: { items: [] },
    notes: ['第一代选型','第二代落点'],
    retired: [],
  };
  const makePrepared = (operationId, seqs, text) => ({
    sessionId: session.id,
    sourceTokens: 1_000,
    request: {
      operationId,
      candidate: { candidateId: 'fixture', snapshotId, sourceSeqs: [...seqs] },
      summary: [{ type: 'text', text }],
      summaryText: text,
      provider: 'forge-context',
      model: 'T1',
      maxTokens: 0,
      usage: {},
      metadata: { v2: stage },
    },
  });
  const state = { prepareCalls: 0, reviewCalls: 0, draftCalls: 0 };
  const prepare = async (_session, opts) => {
    state.prepareCalls += 1;
    if (opts.review) {
      state.reviewCalls += 1;
      const review = await opts.review({ items: [] });
      return makePrepared(opts.operationId, opts.seqs, `T1\n${review.note ?? ''}`);
    }
    return makePrepared(opts.operationId, opts.seqs, 'base summary');
  };
  return { session, snapshotId, stage, makePrepared, state, prepare };
}

const modelOptions = {
  enabled: true,
  provider: 'fixture',
  model: 'fixture-model',
  reasoningEffort: undefined,
  timeoutMs: 500,
  maxOutputTokens: 128,
  maxInputChars: 4_000,
};

test('prewarm is non-blocking and take only reads settled results', async () => {
  const api = await load();
  const f = fixture(api);
  const gate = deferred();
  const synth = new api.Synthesizer({ prepare: f.prepare, maxEntries: 4, maxInflight: 2 });
  const request = {
    operationId: 'warm-T1',
    tier: 'T1',
    seqs: [11, 12],
    count: () => 10,
    review: async () => {
      await gate.promise;
      return { review: { note: 'warm note' } };
    },
  };
  const started = Date.now();
  const first = synth.prewarm(f.session, request);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 100, `prewarm blocked for ${elapsed}ms`);
  assert.equal(first.state, 'pending');
  assert.equal(synth.take(f.session, request).state, 'pending');
  gate.resolve();
  await tick();
  const ready = synth.take(f.session, request);
  assert.equal(ready.state, 'ready');
  assert.match(ready.result.prepared.request.summaryText, /warm note/);
  assert.equal(synth.take(f.session, request).result.warm, false); // stored result is not a consume
  synth.releaseSession(f.session);
});

test('synthesize waitMs=0 returns deterministic result while warm is pending', async () => {
  const api = await load();
  const f = fixture(api);
  const gate = deferred();
  const synth = new api.Synthesizer({
    prepare: f.prepare,
    draft: async () => { await gate.promise; return { text: 'model draft' }; },
    maxEntries: 4,
    maxInflight: 2,
  });
  const request = {
    operationId: 'warm-T2',
    tier: 'T2',
    seqs: [11, 12],
    count: () => 10,
    model: { runtime: {}, options: modelOptions },
    waitMs: 0,
  };
  const started = Date.now();
  const result = await synth.synthesize(f.session, request);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 150, `zero-wait consume blocked for ${elapsed}ms`);
  assert.equal(result.enriched, false);
  assert.equal(result.prepared.request.summaryText, 'base summary');
  assert.ok(result.diagnostics.some((d) => d.code === 'WARMUP_PENDING'));
  gate.resolve();
  await tick();
  const warm = synth.take(f.session, request);
  assert.equal(warm.state, 'ready');
  assert.equal(warm.result.enriched, true);
  assert.match(warm.result.prepared.request.summaryText, /model draft/);
  synth.releaseSession(f.session);
});

test('cancel aborts an in-flight warm and leaves a safe CANCELLED diagnostic', async () => {
  const api = await load();
  const f = fixture(api);
  const reviewStarted = deferred();
  const synth = new api.Synthesizer({ prepare: f.prepare, maxEntries: 4, maxInflight: 2 });
  const request = {
    operationId: 'cancel-T1',
    tier: 'T1',
    seqs: [11, 12],
    count: () => 10,
    review: (_facts, signal) => new Promise((_resolve, reject) => {
      reviewStarted.resolve();
      signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' })), { once: true });
    }),
  };
  assert.equal(synth.prewarm(f.session, request).state, 'pending');
  await reviewStarted.promise;
  assert.equal(synth.cancel(f.session), 1);
  await tick();
  const failed = synth.take(f.session, request);
  assert.equal(failed.state, 'failed');
  assert.ok(failed.diagnostics.some((d) => d.code === 'CANCELLED'));
  assert.doesNotMatch(JSON.stringify(failed.diagnostics), /cancelled/);
  synth.releaseSession(f.session);
});

test('T2 model draft is applied only through the gain gate and carries its route', async () => {
  const api = await load();
  const f = fixture(api);
  const synth = new api.Synthesizer({
    prepare: f.prepare,
    draft: async (_runtime,_options,input) => {const body=JSON.parse(input.text);assert.equal(body.focus,'解释改道');assert.deepEqual(body.parentNotes,['第一代选型']);return {text:'模型提炼内容'};},
    maxEntries: 4,
    maxInflight: 2,
  });
  const request = {
    operationId: 'enrich-T2', hint:'解释改道',
    tier: 'T2',
    seqs: [11, 12],
    count: () => 10,
    model: { runtime: {}, options: modelOptions },
    waitMs: 200,
  };
  const result = await synth.synthesize(f.session, request);
  assert.equal(result.enriched, true);
  assert.deepEqual(result.prepared.request.metadata.v2.notes,['模型提炼内容']);
  assert.match(result.prepared.request.summaryText, /模型提炼内容/);
  assert.deepEqual(result.route, { provider: 'fixture', model: 'fixture-model' });
  assert.equal(result.prepared.request.model, 'fixture-model');
  synth.releaseSession(f.session);
});

const eventOf = (seq, text) => ({
  seq,
  type: 'user/message',
  data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text }] } },
});

test('T2 超长 transcript 仍产生合法 JSON 且不超 maxInputChars，parentNotes 完整', async () => {
  const api = await load();
  const f = fixture(api);
  const events = new Map([
    [11, eventOf(11, '长文本'.repeat(4_000))],
    [12, eventOf(12, '更多长文本'.repeat(4_000))],
    [13, eventOf(13, '尾部节点')],
  ]);
  const session = { ...f.session, eventAt: (seq) => events.get(seq) };
  const maxChars = 900;
  let captured = '';
  const synth = new api.Synthesizer({
    prepare: f.prepare,
    draft: async (_runtime, _options, input) => {
      captured = input.text;
      assert.ok(captured.length <= maxChars, `input ${captured.length} > ${maxChars}`);
      const body = JSON.parse(captured);
      assert.deepEqual(body.parentNotes, ['第一代选型']);
      return { text: '预算内模型草稿' };
    },
    maxEntries: 4,
    maxInflight: 2,
  });
  const result = await synth.synthesize(session, {
    operationId: 'bounded-t2-json',
    hint: '解释改道',
    tier: 'T2',
    seqs: [11, 12],
    count: () => 10,
    model: { runtime: {}, options: { ...modelOptions, maxInputChars: maxChars } },
    waitMs: 200,
  });
  assert.equal(result.enriched, true);
  assert.doesNotThrow(() => JSON.parse(captured));
  synth.releaseSession(session);
});

test('allowTailAppend 下等待期间尾部追加不会丢弃模型草稿', async () => {
  const api = await load();
  const f = fixture(api);
  const events = new Map([
    [11, eventOf(11, '第一轮')],
    [12, eventOf(12, '第二轮')],
    [13, eventOf(13, '保留尾节点')],
  ]);
  const session = { ...f.session, eventAt: (seq) => events.get(seq) };
  const started = deferred();
  const release = deferred();
  const synth = new api.Synthesizer({
    prepare: f.prepare,
    draft: async () => {
      started.resolve();
      await release.promise;
      return { text: '尾追加后仍保留的模型草稿' };
    },
    maxEntries: 4,
    maxInflight: 2,
  });
  const pending = synth.synthesize(session, {
    operationId: 'tail-append-t2',
    tier: 'T2',
    seqs: [11, 12],
    count: () => 10,
    model: { runtime: {}, options: modelOptions },
    waitMs: 500,
    allowTailAppend: true,
  });
  await started.promise;
  session.surface.nodes.push(99);
  events.set(99, eventOf(99, '等待期间追加'));
  release.resolve();
  const result = await pending;
  assert.equal(result.enriched, true);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /STALE_SNAPSHOT/);
  assert.match(result.prepared.request.summaryText, /尾追加后仍保留的模型草稿/);
  synth.releaseSession(session);
});

test('rebasePrepared 从 metadata.v2 保留 T2 tier 并同步历史 sourceSeqs', async () => {
  const api = await load();
  const replacement = (seq, startSeq) => ({
    seq,
    type: 'user/message',
    surfaceOp: { op: 'replace', startSeq, endSeq: startSeq },
    data: {
      source: { kind: 'forge-context-retired' },
      message: { content: [{ type: 'text', text: `retired-${startSeq}` }] },
    },
  });
  const events = new Map([
    [4, replacement(4, 2)],
    [5, replacement(5, 3)],
  ]);
  const session = {
    id: 'rebase-tier-fixture',
    surface: { nodes: [1, 4, 5] },
    eventAt: (seq) => events.get(seq),
    snapshotEvents: () => [...events.values()],
  };
  const prepared = {
    sessionId: session.id,
    sourceTokens: 3,
    request: {
      operationId: 'rebase-tier',
      candidate: { candidateId: 'T2:old', snapshotId: 'old-snapshot', sourceSeqs: [2, 3] },
      summary: [{ type: 'text', text: 'old summary' }],
      summaryText: 'old summary',
      provider: 'forge-context',
      model: 'fixture-model',
      maxTokens: 0,
      usage: {},
      metadata: {
        v2: {
          tier: 'T2',
          facts: { items: [] },
          notes: [],
          retired: [],
          sourceSeqs: [1, 2, 3],
        },
      },
    },
  };
  const rebased = api.rebasePrepared(session, prepared, () => 10);
  assert.ok(rebased);
  assert.match(rebased.request.candidate.candidateId, /^T2:/);
  assert.deepEqual(rebased.request.candidate.sourceSeqs, [4, 5]);
  assert.deepEqual(rebased.request.metadata.v2.sourceSeqs, [1, 4, 5]);
});
