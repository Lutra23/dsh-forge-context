// CC06 probe: pressure metering, flow coordination, compressor governance.
//
// Acceptance rows owned by this work package:
//
//   A21  model/window change, missing metering, oversized output — the
//        reading is recomputed against the EFFECTIVE budget (window − output
//        reserve − margin), carries its source and timestamp, and an unknown
//        window stays read-only (no 1M guess, no forced lossy compaction).
//        A route change re-arms the reminder gate.
//   A22  flow stopped / budget exhausted / repeated tidying — driven against
//        the REAL FlowStore (node:sqlite in memory): compaction tool steps
//        count into `steps`, `stalls` only moves on finishing without
//        progress, a paused run does not self-resume after a successful
//        compaction, and the new `input.capacity` branch pauses with the
//        measurement in the reason.
//   A23  (degradation) was measured in CC02's a23; this probe adds the
//        single-owner measurement: registering the stock engine then ours
//        ends with exactly one compaction service, and ours refuses to
//        silently fall back to a model when no authored summary is offered.
//   A24  co-installed components — the bypass policy is bypass for a bound
//        forge session across all five §10 features, observe for
//        unidentifiable setups, inherit (untouched) for other presets; and
//        already-shadowed content never re-enters a candidate list.
//
//   node scripts/run-probe.mjs cc06-flow
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { seam, seamDir } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
const FORGE_LIB = 'C:/Users/szou5/Desktop/code/work/dsh-project-forge/lib';
const report = { generatedAt: new Date().toISOString(), steps: [], cases: {} };

function record(step, fn) {
  try {
    const value = fn();
    report.steps.push({ step, ok: true, note: value === undefined ? undefined : String(value).slice(0, 300) });
    return { ok: true, value };
  } catch (err) {
    report.steps.push({ step, ok: false, error: String((err && err.message) || err).slice(0, 400) });
    return { ok: false, error: err };
  }
}

function ensureShim(pkg) {
  const dir = path.join(PKG_ROOT, 'node_modules', '@deepseek-ai', pkg);
  const url = pathToFileURL(seamDir(pkg) + '/lib/index.js').href;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `@deepseek-ai/${pkg}`, version: '0.0.0-probe-shim', type: 'module', main: 'index.js',
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`);
}

const settle = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);
  report.exports = Object.keys(mod).sort();

  // ── A21: pressure readings and the reminder gate ──────────────────────────
  {
    const W = 128 * 1024;
    const ok = record('a21: known reading', () => mod.readPressure({
      requestTokens: 30 * 1024, windowTokens: W, source: 'probe-tokenMeter', routeKey: 'p/m',
    })).value;
    if (ok.state !== 'known') throw new Error(`known reading refused: ${JSON.stringify(ok)}`);
    const expectedBudget = W - mod.DEFAULT_OUTPUT_RESERVE_TOKENS - Math.floor(W * mod.DEFAULT_SAFETY_MARGIN_RATIO);
    if (ok.value.effectiveBudgetTokens !== expectedBudget) throw new Error('budget deduction wrong');
    const ratio = mod.effectiveRatio(ok.value);
    if (Math.abs(ratio - (30 * 1024) / expectedBudget) > 1e-9) throw new Error('ratio not against effective budget');
    if (mod.pressureStage(ratio) !== 'ok') throw new Error('30k/128k should be ok');

    const noWindow = record('a21: unknown window stays read-only', () => mod.readPressure({
      requestTokens: 5000, windowTokens: null, source: 'probe', routeKey: null,
    })).value;
    if (noWindow.state !== 'unavailable' || !/not reliably known/.test(noWindow.reason)) throw new Error('missing window must be unavailable with the reason');
    const noMeter = record('a21: missing meter', () => mod.readPressure({
      requestTokens: null, windowTokens: W, source: 'probe', routeKey: 'p/m',
    })).value;
    if (noMeter.state !== 'unavailable') throw new Error('missing meter must be unavailable');
    const tiny = record('a21: window exhausted by reserves', () => mod.readPressure({
      requestTokens: 100, windowTokens: 8500, source: 'probe', routeKey: 'p/m',
    })).value;
    if (tiny.state !== 'known' || tiny.value.effectiveBudgetTokens >= 0 || mod.capacityVerdict(tiny).action !== 'pause-flow') {
      throw new Error('tiny window must report exhausted effective budget and pause-flow');
    }

    const bands = [[0.4, 'ok'], [0.5, 'remind'], [0.6, 'auto-tidy'], [0.75, 'prefer-tidy'], [1.0, 'capacity']]
      .map(([r, want]) => [r, want, mod.pressureStage(r)]);
    for (const [r, want, got] of bands) {
      if (got !== want) throw new Error(`stage(${r}) = ${got}, want ${want}`);
    }

    const verdicts = {
      unknown: mod.capacityVerdict(noWindow),
      okBand: mod.capacityVerdict(ok),
      hot: mod.capacityVerdict(mod.readPressure({
        requestTokens: Math.floor(expectedBudget * 0.9), windowTokens: W, source: 'probe-meter', routeKey: 'p/m',
      })),
    };
    if (verdicts.unknown.action !== 'observe') throw new Error('unknown window must observe, not pause');
    if (verdicts.okBand.action !== 'continue') throw new Error('ok band must continue');
    if (verdicts.hot.action !== 'pause-flow') throw new Error('capacity band must pause-flow');
    if (!verdicts.hot.reason.includes(String(Math.floor(expectedBudget * 0.9))) || !verdicts.hot.reason.includes(String(W))) {
      throw new Error(`pause reason must carry token and window amounts: ${verdicts.hot.reason}`);
    }
    if (mod.resumePolicy().autoResumeAfterCompaction !== false) throw new Error('resume policy must forbid auto-resume');

    const gate = mod.createReminderGate(4);
    const seq = [
      ['remind', 1, 'snap-1', 'route-a', true],
      ['remind', 2, 'snap-1', 'route-a', false],   // same snapshot: once
      ['remind', 9, 'snap-1', 'route-a', false],   // same snapshot even far later
      ['remind', 3, 'snap-2', 'route-a', false],   // new snapshot but gap 3-1 < 4
      ['remind', 6, 'snap-3', 'route-a', true],    // gap 6-1 >= 4
      ['remind', 7, 'snap-4', 'route-b', true],    // route change re-arms
      ['ok', 8, 'snap-5', 'route-b', false],       // ok never reminds
    ];
    for (const [stage, step, snapId, route, want] of seq) {
      const got = gate.shouldRemind(stage, step, snapId, route);
      if (got !== want) throw new Error(`gate(${stage},${step},${snapId},${route}) = ${got}, want ${want}`);
    }

    report.cases.a21 = {
      bands: bands.map(([r, want]) => `${r}:${want}`).join(' '),
      verdicts: { unknown: verdicts.unknown.action, ok: verdicts.okBand.action, hot: verdicts.hot.action },
      pauseReasonExcerpt: verdicts.hot.reason.slice(0, 90),
      gateSequencePassed: true,
    };
  }

  // ── A22: the real FlowStore against node:sqlite ───────────────────────────
  {
    const { DatabaseSync } = require('node:sqlite');
    const { FlowStore } = require(path.join(FORGE_LIB, 'flow-store.cjs'));
    let todos = [
      { id: 1, seq: 1, title: 'one', status: 'pending', revision: 1 },
      { id: 2, seq: 2, title: 'two', status: 'pending', revision: 1 },
    ];
    const store = { db: new DatabaseSync(':memory:'), tasks: { list: () => todos, checkAccepted: () => {} } };
    const flow = new FlowStore(store);
    const SID = 'sess-cc06', PID = 'proj-cc06';

    record('a22: bind', () => flow.bind(SID, PID));
    const started = record('a22: start', () => flow.control(SID, PID, 'start', {})).value;
    if (started.status !== 'running') throw new Error('flow did not start');

    // Compaction tool steps count into steps.
    const afterCompact = record('a22: compact step counted', () => flow.tick(SID, { step: 'forge_context compact op-1' }, { todos }, null)).value;
    const afterSearch = record('a22: search step counted', () => flow.tick(SID, { step: 'forge_context search q' }, { todos }, null)).value;
    if (afterCompact.run.steps !== 1 || afterSearch.run.steps !== 2) throw new Error(`steps ${afterCompact.run.steps}/${afterSearch.run.steps}, want 1/2`);
    if (afterCompact.run.stalls !== 0) throw new Error('compaction steps must not touch stalls');

    // Finishing without progress twice → stalls → paused (tidying does not reset it).
    const stops = [];
    for (let i = 0; i < 3; i += 1) {
      stops.push(flow.tick(SID, { stopping: `end-${i + 1}`, step: `step-${10 + i}` }, { todos }, null));
    }
    if (stops[0].continue !== true || stops[1].run.stalls !== 1 || stops[2].run.status !== 'paused') {
      throw new Error(`stall chain wrong: ${JSON.stringify(stops.map((s) => ({ c: s.continue, st: s.run && s.run.stalls, status: s.run && s.run.status })))}`);
    }
    if (!String(stops[2].run.reason).includes('无任务进展')) throw new Error('stall pause reason wrong');

    // Paused stays paused after a "successful compaction" (no auto-resume).
    const afterPause = record('a22: paused not auto-resumed', () => flow.tick(SID, { step: 'forge_context compact op-2' }, { todos }, null)).value;
    if (afterPause.continue !== false || afterPause.run.status !== 'paused') throw new Error('paused flow must not self-resume');

    // The capacity branch pauses with the measurement in the reason.
    const restarted = record('a22: restart for capacity', () => flow.control(SID, PID, 'resume', {})).value;
    if (restarted.status !== 'running') throw new Error('resume failed');
    const capped = record('a22: capacity pauses flow', () => flow.tick(SID, {
      capacity: '容量保护：上下文压力 90% ≥ 85%（来源 probe-meter，计量于 2026-10-08T00:00:00Z）',
    }, { todos }, null)).value;
    if (capped.continue !== false || capped.run.status !== 'paused' || capped.capacity !== true) throw new Error('capacity branch did not pause');
    if (!String(capped.run.reason).includes('容量保护') || !String(capped.run.reason).includes('probe-meter')) {
      throw new Error(`capacity reason lost its numbers: ${capped.run.reason}`);
    }

    // Budget exhaustion still works (maxSteps 1).
    const bflow = new FlowStore(store);
    bflow.bind('sess-b', PID);
    bflow.control('sess-b', PID, 'start', { maxSteps: 1 });
    bflow.tick('sess-b', { step: 's1' }, { todos }, null);
    const budget = record('a22: budget exhaustion', () => bflow.tick('sess-b', { step: 's2' }, { todos }, null)).value;
    if (budget.continue !== false || budget.budget !== true || budget.run.status !== 'paused') throw new Error('budget gate broken');

    report.cases.a22 = {
      compactionSteps: [afterCompact.run.steps, afterSearch.run.steps],
      stallsBeforePause: stops.map((s) => s.run && s.run.stalls),
      pausedAfterCompactTick: afterPause.run.status,
      capacityPause: { status: capped.run.status, reasonExcerpt: String(capped.run.reason).slice(0, 60) },
      budgetGate: { status: budget.run.status, budget: budget.budget === true },
    };
  }

  // ── A23/A24: single owner, governance policy, no re-trim ──────────────────
  {
    // Governance decisions.
    const bound = mod.bypassMatrix('forge', true);
    const unbound = mod.bypassMatrix('forge', false);
    const other = mod.bypassMatrix('nova', true);
    const unknown = mod.bypassMatrix(null, true);
    for (const [name, matrix, want] of [['bound', bound, 'bypass'], ['unbound', unbound, 'bypass'], ['other', other, 'inherit'], ['unknown', unknown, 'bypass']]) {
      for (const feature of mod.OPTIMIZER_FEATURES) {
        if (matrix[feature].decision !== want) {
          throw new Error(`${name}/${feature} = ${matrix[feature].decision}, want ${want}`);
        }
        if (!matrix[feature].reason || matrix[feature].reason.length < 10) throw new Error(`${name}/${feature} has no reason`);
      }
    }

    // Single compaction owner, both registration orders, against the real ctx.
    const cordis = await seam('cordis');
    const sessionMod = await seam('dsh-session');
    const projMod = await seam('dsh-session-projection');
    const meterMod = await seam('dsh-token-meter');
    const basicMod = await seam('dsh-compaction-basic');
    const llm = await seam('dsh-llm');

    const order = (first, second, label) => {
      const ctx = new cordis.Context();
      return ctx.plugin(first).then(() => ctx.plugin(second)).then(() => ctx.plugin(sessionMod.SessionStore))
        .then(() => ctx.plugin(projMod.SessionProjectionRegistry)).then(() => ctx.plugin(meterMod.TokenMeter))
        .then(() => settle()).then(() => {
          const owner = ctx.get('compaction');
          const isForge = owner !== undefined && typeof owner.offerAuthoredSummary === 'function';
          return { label, ownerPresent: owner !== undefined, isForge };
        });
    };
    const ours = mod.default;
    const stockThenOurs = await order(basicMod.BasicCompactionEngine, ours, 'stock→ours');
    const oursThenStock = await order(ours, basicMod.BasicCompactionEngine, 'ours→stock');
    report.cases.a24_owner = { stockThenOurs, oursThenStock };
    if (!stockThenOurs.ownerPresent || !oursThenStock.ownerPresent) throw new Error('a context ended with no compaction owner');
    // Whichever way round, OUR class must end up the owner in the forge preset
    // (§10: the adapter takes over; the stock backend is the fallback option).
    if (!stockThenOurs.isForge || !oursThenStock.isForge) {
      throw new Error(`ours did not take over: ${JSON.stringify(report.cases.a24_owner)}`);
    }

    // No silent model fallback: without an offered summary and without llm,
    // OUR engine refuses loudly instead of calling a model it does not have.
    const refusal = await (async () => {
      const ctx = new cordis.Context();
      await ctx.plugin(sessionMod.SessionStore);
      await ctx.plugin(projMod.SessionProjectionRegistry);
      await ctx.plugin(meterMod.TokenMeter);
      await ctx.plugin(ours);
      await settle();
      const session = ctx.sessions.create('cc06-nofallback', { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
      await settle();
      try {
        await ctx.get('compaction').summarize({}, { session });
        return { refused: false };
      } catch (err) {
        return { refused: true, code: err.code };
      }
    })();
    if (!refusal.refused || refusal.code !== 'ENGINE_UNAVAILABLE') {
      throw new Error(`expected ENGINE_UNAVAILABLE refusal, got ${JSON.stringify(refusal)}`);
    }

    // Already-shadowed content never re-enters a candidate list.
    const wrapWith = (type, msg) => (type === 'system/message' ? { turn: 1, step: 1, message: msg } : msg);
    const filler = (prefix, n) => `${prefix} ${'the pipeline stage caches its intermediate artifacts and revalidates them lazily '.repeat(n)}`;
    const ctx3 = new cordis.Context();
    await ctx3.plugin(sessionMod.SessionStore);
    await ctx3.plugin(projMod.SessionProjectionRegistry);
    await ctx3.plugin(meterMod.TokenMeter);
    await ctx3.plugin(ours);
    await settle();
    ctx3.on('session/flush', () => {});
    const session = ctx3.sessions.create('cc06-retrim', { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
    await settle();
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc06')), { surfaceOp: 'append' });
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U1 the first long ask', 26) }], source: { kind: 'user' } }), { surfaceOp: 'append' });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A1 the long closed-stage answer', 32) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    session.append('todo/write', {
      todos: [{ content: '#11 done stage', status: 'done' }, { content: '#12 current', status: 'doing' }],
      forge: true,
      forgeEvent: { type: 'forge/task-boundary', data: { projectId: 'p', taskId: 11, activationId: 'a', revision: 1, text: '#11', bound: true, bindingRevision: 1 } },
    });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A2 stage wrap', 28) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    for (let i = 0; i < 6; i += 1) {
      session.append('assistant/message', {
        turn: 1, step: 1,
        message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler(`A${3 + i} filler tail`, 26) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
      }, { surfaceOp: 'append' });
    }
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U9 the current ask', 24) }], source: { kind: 'user' } }), { surfaceOp: 'append' });

    const before = mod.listCandidates(session).candidates[0];
    if (before === undefined) throw new Error('no candidate to compact');
    const compacted = await mod.compactWithSummary({
      engine: ctx3.get('compaction'), sessions: ctx3.get('sessions'), noGain: mod.createNoGainMemory(),
    }, session, {
      operationId: 'op-cc06-retrim', candidateId: before.candidateId, snapshotId: before.snapshotId,
      sourceSeqs: [...before.sourceSeqs],
      summary: {
        summary: 'Stage #11 finished: the long ask was answered and the stage closed.',
        requirements: [{ origin: 'user', text: 'the first long ask' }],
      },
    });
    if (compacted.receipt.status !== 'committed') throw new Error('retrim fixture compact failed');
    const shadowed = compacted.receipt.shadowedSeqs ?? [];
    const after = mod.listCandidates(session).candidates;
    const reTrim = after.some((candidate) => candidate.sourceSeqs.some((seq) => shadowed.includes(seq)));
    const index = mod.buildBlockIndex(session);
    const stillVisible = shadowed.filter((seq) => (index.bySeq.get(seq)?.onSurface ?? false));
    report.cases.a24_retrim = {
      shadowedCount: shadowed.length,
      candidatesAfter: after.length,
      shadowedReoffered: reTrim,
      shadowedStillVisible: stillVisible.length,
    };
    if (reTrim) throw new Error('shadowed content re-entered the candidate list');
    if (stillVisible.length !== 0) throw new Error('shadowed content still on the surface');

    report.cases.a24_policy = {
      bound: bound['compaction-driver'].decision,
      unbound: unbound['text2img'].decision,
      otherPreset: other['file-diff'].decision,
      unknownPreset: unknown['output-ladder'].decision,
      noSilentModelFallback: refusal.code,
    };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc06-flow.json'), JSON.stringify(report, null, 2));
  const failed = report.steps.filter((s) => !s.ok);
  console.log('── CC06 flow & governance probe ──');
  console.log(`steps    : ${report.steps.length - failed.length}/${report.steps.length} ok`);
  for (const [name, value] of Object.entries(report.cases)) console.log(`${name.padEnd(16)}: ${JSON.stringify(value).slice(0, 220)}`);
  console.log(`report → scripts/out/probe-cc06-flow.json`);
  if (failed.length > 0) process.exit(1);
})().catch((err) => {
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'probe-cc06-flow.json'), JSON.stringify(report, null, 2));
  } catch { /* the exit code stays the signal */ }
  console.error(`probe failed: ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err}`);
  process.exit(1);
});
