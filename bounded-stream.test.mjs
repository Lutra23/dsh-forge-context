import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const load = () => import('./dist/index.mjs');

const neverIterable = () => ({
  [Symbol.asyncIterator]() {
    return {
      next: () => new Promise(() => undefined),
      return: () => new Promise(() => undefined),
    };
  },
});

const textIterable = (chunks, close = () => Promise.resolve()) => ({
  [Symbol.asyncIterator]() {
    let i = 0;
    return {
      next: async () => i < chunks.length
        ? { done: false, value: { type: 'text-delta', text: chunks[i++] } }
        : { done: true, value: undefined },
      return: close,
    };
  },
});

test('bounded stream: never-settling next returns at deadline', async () => {
  const { consumeBoundedText } = await load();
  const started = Date.now();
  const result = await consumeBoundedText({
    open: neverIterable,
    timeoutMs: 25,
    maxChars: 100,
    textOf: () => '',
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.diagnostic.code, 'TIMEOUT');
  assert.ok(elapsed < 1000, `bounded return took ${elapsed}ms`);
});

test('bounded stream: never-settling return does not block completion', async () => {
  const { consumeBoundedText } = await load();
  const started = Date.now();
  const result = await consumeBoundedText({
    open: () => textIterable(['ok'], () => new Promise(() => undefined)),
    timeoutMs: 100,
    maxChars: 100,
    textOf: (chunk) => chunk.text,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, true);
  assert.equal(result.text, 'ok');
  assert.ok(elapsed < 1000, `completion waited for return(): ${elapsed}ms`);
});

test('bounded stream: parent abort wins even against a hostile iterator', async () => {
  const { consumeBoundedText } = await load();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const result = await consumeBoundedText({
    open: neverIterable,
    signal: controller.signal,
    timeoutMs: 5_000,
    maxChars: 100,
    textOf: () => '',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.diagnostic.code, 'CANCELLED');
});

test('bounded stream: EPIPE is mapped without upstream message leakage', async () => {
  const { consumeBoundedText } = await load();
  const secret = 'credential-echo-DO-NOT-LOG';
  const result = await consumeBoundedText({
    open: () => ({
      [Symbol.asyncIterator]() {
        return {
          next: () => Promise.reject(Object.assign(new Error(secret), { code: 'EPIPE' })),
          return: () => Promise.resolve({ done: true }),
        };
      },
    }),
    timeoutMs: 500,
    maxChars: 100,
    textOf: () => '',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'stream-error');
  assert.equal(result.diagnostic.code, 'EPIPE');
  assert.doesNotMatch(JSON.stringify(result.diagnostic), new RegExp(secret));
});

const stageIterable = (chunks, close = async () => ({ done: true })) => ({
  [Symbol.asyncIterator]() {
    let i = 0;
    return {
      next: async () => i < chunks.length
        ? { done: false, value: chunks[i++] }
        : { done: true, value: undefined },
      return: close,
    };
  },
});

const t2Options = (overrides = {}) => ({
  enabled: true,
  provider: 'fixture',
  model: 'fixture',
  reasoningEffort: undefined,
  timeoutMs: 1_000,
  maxOutputTokens: 4_096,
  maxInputChars: 8_000,
  ...overrides,
});

test('bounded stage stream: timeout closes the iterator and swallows late rejection', async () => {
  const { consumeBoundedStageStream } = await load();
  let returned = 0;
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const started = Date.now();
    const result = await consumeBoundedStageStream({
      open: () => ({
        [Symbol.asyncIterator]() {
          return {
            next: () => new Promise((_, reject) => {
              setTimeout(() => reject(new Error('late-transport-reject')), 40);
            }),
            return: () => {
              returned += 1;
              return new Promise(() => undefined);
            },
          };
        },
      }),
      timeoutMs: 20,
      maxChars: 100,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.equal(result.diagnostic.code, 'TIMEOUT');
    assert.ok(Date.now() - started < 1_000);
    assert.equal(returned, 1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('bounded stage stream: finish usage is preserved and missing finish is rejected', async () => {
  const { consumeBoundedStageStream } = await load();
  const usage = { inputTokens: 3, outputTokens: 5 };
  const complete = await consumeBoundedStageStream({
    open: () => stageIterable([
      { type: 'text-delta', text: '阶段正文' },
      { type: 'finish', reason: { kind: 'stop' }, usage },
    ]),
    timeoutMs: 500,
    maxChars: 100,
  });
  assert.equal(complete.ok, true);
  assert.equal(complete.text, '阶段正文');
  assert.deepEqual(complete.usage, usage);

  const missing = await consumeBoundedStageStream({
    open: () => stageIterable([{ type: 'text-delta', text: '未完成' }]),
    timeoutMs: 500,
    maxChars: 100,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'finish-missing');

  const over = await consumeBoundedStageStream({
    open: () => stageIterable([{ type: 'text-delta', text: 'abcd' }]),
    timeoutMs: 500,
    maxChars: 3,
  });
  assert.equal(over.ok, false);
  assert.equal(over.reason, 'output-over-budget');
});

test('route breaker: half-open probe is exclusive, releaseable and decays old failures', async () => {
  const { RouteBreaker } = await load();
  const route = { provider: 'fixture', model: 'half-open' };
  let now = 0;
  const breaker = new RouteBreaker({
    threshold: 1,
    cooldownMs: 10,
    decayWindowMs: 100,
    now: () => now,
  });
  breaker.recordFailure(route);
  assert.equal(breaker.canAttempt(route), false);
  now = 10;
  assert.equal(breaker.canAttempt(route), true);
  assert.equal(breaker.tryAcquire(route), true);
  assert.equal(breaker.tryAcquire(route), false);
  assert.equal(breaker.canAttempt(route), false);
  breaker.releaseProbe(route);
  assert.equal(breaker.tryAcquire(route), true);
  breaker.recordFailure(route);
  assert.equal(breaker.canAttempt(route), false);
  now = 20;
  assert.equal(breaker.canAttempt(route), true);
  breaker.recordSuccess(route);
  assert.deepEqual(breaker.stateOf(route), { failures: 0, openUntil: 0, open: false });

  let decayNow = 0;
  const decaying = new RouteBreaker({
    threshold: 3,
    decayWindowMs: 100,
    now: () => decayNow,
  });
  decaying.recordFailure(route);
  decayNow = 99;
  assert.equal(decaying.recordFailure(route).failures, 2);
  decayNow = 200;
  assert.equal(decaying.recordFailure(route).failures, 1);
});

test('content tokens: PDF/audio/file base64 and opaque data URIs use the fixed estimate', async () => {
  const { estimateContentTokens, IMAGE_TOKEN_ESTIMATE } = await load();
  const base64 = `data:application/pdf;base64,${'A'.repeat(200_000)}`;
  const blocks = [
    { type: 'file', mimeType: 'application/pdf', data: base64 },
    { type: 'input_audio', media_type: 'audio/wav', data: base64 },
    { type: 'document', source: { media_type: 'application/octet-stream', data: base64 } },
    base64,
  ];
  for (const block of blocks) {
    assert.equal(estimateContentTokens([block]), IMAGE_TOKEN_ESTIMATE);
  }
  assert.equal(estimateContentTokens([{ type: 'video', data: 'https://fixture/video' }]), IMAGE_TOKEN_ESTIMATE);
});

test('T2 draft: head-tail truncation preserves the final pending work', async () => {
  const { draftWithModelDetailed } = await load();
  const head = '1. 落点：已完成。\n2. 改动与验证：单测通过。\n' + '前段说明。'.repeat(600);
  const tail = '4. 剩余待办：真实未决：等待主控构建；下一步：复跑门禁。';
  const source = `${head}${'中段填充。'.repeat(700)}${tail}`;
  assert.ok(source.length > 5_000);
  const detail = await draftWithModelDetailed({
    async *stream() {
      yield { type: 'text-delta', text: source };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, t2Options(), { sessionId: 't2-truncation', text: 'input' });
  assert.equal(detail.truncated, true);
  assert.match(detail.text, /^1\. 落点：已完成。/);
  assert.match(detail.text, /…（中段因长度上限省略）…/);
  assert.match(detail.text, /真实未决：等待主控构建；下一步：复跑门禁。$/);
  assert.ok(detail.text.length <= 5_000);
});

test('T2 draft: MODEL_FALLBACK does not pollute the shared breaker or hold its probe', async () => {
  const { draftWithModelDetailed, RouteBreaker } = await load();
  const route = { provider: 'fixture', model: 'fixture' };
  let now = 0;
  const breaker = new RouteBreaker({ threshold: 1, cooldownMs: 10, now: () => now });
  breaker.recordFailure(route);
  now = 10;
  const detail = await draftWithModelDetailed({
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, t2Options(), { sessionId: 't2-empty', text: 'input' }, breaker);
  assert.equal(detail.diagnostic.code, 'MODEL_FALLBACK');
  assert.equal(breaker.stateOf(route).failures, 1);
  assert.equal(breaker.canAttempt(route), true);
  assert.equal(breaker.tryAcquire(route), true);
  breaker.releaseProbe(route);
});

test('StageNote budget includes triageSection and rejects before opening a stream', async () => {
  const { StageNoteService } = await load();
  let called = false;
  const service = new StageNoteService({
    async *stream() {
      called = true;
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, {
    enabled: true,
    timeoutMs: 500,
    maxInputChars: 80,
    maxOutputTokens: 128,
    maxNoteChars: 1_600,
    diary: false,
  });
  const result = await service.summarize({
    sessionId: 'stage-budget',
    stageKey: 'stage-1',
    sourceHash: 'hash',
    route: { provider: 'fixture', model: 'fixture' },
    ledger: 'L',
    transcript: 'T',
    pendingFailures: [{
      seq: 1,
      callSeq: 1,
      verdict: 'failed',
      exitCode: 1,
      command: `npm test ${'x'.repeat(200)}`,
      diagnostic: 'failed',
    }],
  });
  assert.equal(result.kind, 'fallback');
  assert.equal(result.reason, 'input-over-budget');
  assert.equal(called, false);
});

test('StageNote content fallback releases a half-open probe without counting a route failure', async () => {
  const { StageNoteService, RouteBreaker } = await load();
  const route = { provider: 'fixture', model: 'stage-probe' };
  let now = 0;
  const breaker = new RouteBreaker({ threshold: 1, cooldownMs: 10, now: () => now });
  breaker.recordFailure(route);
  now = 10;
  const service = new StageNoteService({
    async *stream() {
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, {
    enabled: true,
    timeoutMs: 500,
    maxInputChars: 5_000,
    maxOutputTokens: 128,
    maxNoteChars: 1_600,
    diary: false,
  }, breaker);
  const result = await service.summarize({
    sessionId: 'stage-probe',
    stageKey: 'stage-1',
    sourceHash: 'hash',
    route,
    ledger: 'L',
    transcript: 'T',
  });
  assert.equal(result.kind, 'fallback');
  assert.equal(result.reason, 'empty-output');
  assert.equal(breaker.stateOf(route).failures, 1);
  assert.equal(breaker.canAttempt(route), true);
  assert.equal(breaker.tryAcquire(route), true);
  breaker.releaseProbe(route);
});

test('StageNote caps in-flight work at 16 and returns busy without opening another stream', async () => {
  const { StageNoteService } = await load();
  const never = () => ({
    [Symbol.asyncIterator]() {
      return {
        next: () => new Promise(() => undefined),
        return: async () => ({ done: true }),
      };
    },
  });
  const service = new StageNoteService({ stream: never }, {
    enabled: true,
    timeoutMs: 5_000,
    maxInputChars: 5_000,
    maxOutputTokens: 128,
    maxNoteChars: 1_600,
    diary: false,
  });
  const controllers = [];
  const pending = [];
  for (let i = 0; i < StageNoteService.MAX_INFLIGHT; i += 1) {
    const controller = new AbortController();
    controllers.push(controller);
    pending.push(service.summarize({
      sessionId: `stage-busy-${i}`,
      stageKey: `stage-${i}`,
      sourceHash: `hash-${i}`,
      route: { provider: 'fixture', model: 'fixture' },
      ledger: 'L',
      transcript: 'T',
    }, controller.signal));
  }
  const busy = await service.summarize({
    sessionId: 'stage-busy-overflow',
    stageKey: 'stage-overflow',
    sourceHash: 'hash-overflow',
    route: { provider: 'fixture', model: 'fixture' },
    ledger: 'L',
    transcript: 'T',
  });
  assert.equal(busy.kind, 'fallback');
  assert.equal(busy.reason, 'busy-inflight');
  controllers.forEach((controller) => controller.abort());
  await Promise.allSettled(pending);
});

test('live options: cached config invalidates on rewrite and default stage output is 4096', async () => {
  const api = await load();
  const dir = mkdtempSync(join(tmpdir(), 'dsh-live-options-'));
  const file = join(dir, 'config.json');
  try {
    writeFileSync(file, JSON.stringify({ stageNote: { maxOutputTokens: 123 } }));
    assert.equal(api.readCachedConfigFile(file).stageNote.maxOutputTokens, 123);
    writeFileSync(file, JSON.stringify({ stageNote: { enabled: true, maxOutputTokens: 456 } }));
    assert.equal(api.readCachedConfigFile(file).stageNote.maxOutputTokens, 456);
    assert.equal(api.resolveLiveFoldOptions({}, file).stageNote.maxOutputTokens, 456);
    assert.equal(api.resolveLiveFoldOptions({}, join(dir, 'missing.json')).stageNote.maxOutputTokens, 4_096);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
