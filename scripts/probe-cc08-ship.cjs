// CC08 probe: ship-readiness — host tools, the shared-service wiring, the
// preset takeover, and the rewrite-hash contract.
//
// Covers the independently-verifiable half of the work package:
//   1. installHostTools registers exactly two tools; the session gate refuses
//      an exec without an agent (the model cannot pass a session in).
//   2. forge_context end-to-end against the REAL engine: status → candidates
//      → compact (the full CC04 chain through the official transaction) —
//      with pins and NO_GAIN shared with the panel service.
//   3. The rewrite-hash contract: the engine-side documents.rewrite hash
//      (CRLF-normalized sha256) equals the plugin parser's sourceHash, so a
//      revise planned against parseBlueprint's hash cannot be refused for a
//      phantom mismatch.
//   4. Source assertions for the deployment surface: preset.patch.yml takes
//      over the compaction owner and disables the second trimmer; the plugin
//      package declares no global bundle patch (preset-only scope, §2.1).
//
//   node scripts/run-probe.mjs cc08-ship
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { seam, seamDir } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
const FORGE_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.resolve(__dirname, '../../dsh-project-forge'), ['package.json', 'lib', 'ui', 'preset.patch.yml']);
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

function ensureForgeContextShim() {
  const dir = path.join(FORGE_ROOT, 'node_modules', '@dsh-external', 'dsh-forge-context');
  // Junction guard (2026-10-08 incident): writing through a deployed
  // junction overwrites the source repo's manifest; skip — the deployed
  // junction already satisfies resolution.
  try { if (fs.lstatSync(dir).isSymbolicLink()) return; } catch { /* absent: create */ }
  const url = pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@dsh-external/dsh-forge-context', version: '0.0.1-probe-shim', type: 'module', main: 'index.js',
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'), `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`);
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) {
    const sub = path.join(dir, 'node_modules', '@deepseek-ai', pkg);
    const seamUrl = pathToFileURL(seamDir(pkg) + '/lib/index.js').href;
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'package.json'), JSON.stringify({
      name: `@deepseek-ai/${pkg}`, version: '0.0.0-probe-shim', type: 'module', main: 'index.js',
    }, null, 2));
    fs.writeFileSync(path.join(sub, 'index.js'),
      `export * from ${JSON.stringify(seamUrl)};\nexport { default } from ${JSON.stringify(seamUrl)};\n`);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  ensureForgeContextShim();
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);

  // ── 1: tool registration and the session gate ────────────────────────────
  const { installHostTools } = require(path.join(FORGE_ROOT, 'lib', 'host-tools.cjs'));
  const dshTools = await seam('dsh-tools');
  {
    const registered = [];
    const ctx = {
      root: {},
      effect() {},
      get(name) { return name === 'compaction' ? { marker: 'engine' } : undefined; },
      tools: { register(tool) { registered.push(tool); } },
    };
    installHostTools(ctx, async () => ({ request: async () => { throw new Error('不应触达 daemon'); } }), dshTools.defineTool);
    const names = registered.map((tool) => tool.name).sort();
    if (names.join(',') !== 'forge_blueprint,forge_context') throw new Error(`registered tools wrong: ${names}`);
    const forgeContext = registered.find((tool) => tool.name === 'forge_context');
    if (forgeContext.isConcurrencySafe() !== false) throw new Error('forge_context must not claim concurrency safety');

    const gated = await record('tools: session gate', () =>
      forgeContext.execute({ action: 'status' }, { }).then(() => ({ code: null }), (err) => ({ code: err.code }))).value;
    if (gated.code !== 'SESSION_NOT_LIVE') throw new Error(`exec without agent must refuse: ${JSON.stringify(gated)}`);

    // blueprint goes to the daemon for the document (never the session).
    const docCalls = [];
    const registered2 = [];
    const ctx2 = {
      root: {},
      effect() {},
      tools: { register(tool) { registered2.push(tool); } },
    };
    installHostTools(ctx2, async () => ({ request: async (msg) => { docCalls.push(msg); return { markdown: '# t\n\n## 1. 执行摘要\n\nhello\n' }; } }), dshTools.defineTool);
    const bp = registered2.find((tool) => tool.name === 'forge_blueprint');
    const outline = await bp.execute({ action: 'outline', documentId: 'doc-1' });
    const parsedOutline = JSON.parse(outline);
    if (parsedOutline.executiveSummary === null || parsedOutline.executiveSummary.text !== 'hello') {
      throw new Error('blueprint outline lost the summary');
    }
    if (docCalls[0].action !== 'documents.read') throw new Error(`blueprint read went elsewhere: ${JSON.stringify(docCalls[0])}`);

    report.cases.tools = { registered: names, sessionGate: gated.code, blueprintDocAction: docCalls[0].action };
  }

  // ── 2: forge_context end-to-end through the real engine ──────────────────
  const cordis = await seam('cordis');
  const sessionMod = await seam('dsh-session');
  const projMod = await seam('dsh-session-projection');
  const meterMod = await seam('dsh-token-meter');
  const llm = await seam('dsh-llm');
  {
    const ctx = new cordis.Context();
    await ctx.plugin(sessionMod.SessionStore);
    await ctx.plugin(projMod.SessionProjectionRegistry);
    await ctx.plugin(meterMod.TokenMeter);
    await ctx.plugin(mod.default);
    await settle();
    ctx.on('session/flush', () => {});

    const wrapWith = (type, msg) => (type === 'system/message' ? { turn: 1, step: 1, message: msg } : msg);
    const filler = (prefix, n) => `${prefix} ${'the pipeline stage caches its intermediate artifacts and revalidates them lazily '.repeat(n)}`;
    const session = ctx.sessions.create('cc08-e2e', { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
    await settle();
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc08')), { surfaceOp: 'append' });
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U1 the long original ask with acceptance criteria', 26) }], source: { kind: 'user' } }), { surfaceOp: 'append' });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A1 the long closed-stage answer', 32) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    session.append('todo/write', {
      todos: [{ content: '#11 done stage', status: 'done' }, { content: '#12 current', status: 'doing' }],
      forge: true,
      forgeTasks: [
        { taskId: 11, seq: 11, status: 'done', revision: 1, title: 'done stage' },
        { taskId: 12, seq: 12, status: 'doing', revision: 1, title: 'current' },
      ],
      forgeEvent: { type: 'forge/task-boundary', data: { projectId: 'p', taskId: 11, activationId: 'a', revision: 1, text: '#11', bound: true, bindingRevision: 1 } },
    });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A2 wrap up the done stage for the tool chain', 28) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    for (let i = 0; i < 6; i += 1) {
      session.append('assistant/message', {
        turn: 1, step: 1,
        message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler(`A${3 + i} filler tail to push the window out`, 26) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
      }, { surfaceOp: 'append' });
    }
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U9 the current ask', 24) }], source: { kind: 'user' } }), { surfaceOp: 'append' });

    const registered2 = [];
    const hostCtx = {
      root: {},
      effect() {},
      get: (name) => ctx.get(name),
      tools: { register(tool) { registered2.push(tool); } },
    };
    installHostTools(hostCtx, async () => { throw new Error('不应触达 daemon'); }, dshTools.defineTool);
    const tool = registered2.find((t) => t.name === 'forge_context');
    const exec = { agent: { session, ctx }, signal: new AbortController().signal };

    const statusJson = await tool.execute({ action: 'status' }, exec);
    if (!statusJson.includes('snapshotId')) throw new Error('tool status malformed');
    const candidatesJson = await tool.execute({ action: 'candidates' }, exec);
    const candidates = JSON.parse(candidatesJson);
    if (candidates.candidates.length === 0) throw new Error('no candidates through the tool');
    const top = candidates.candidates[0];

    // Pin one seq through the PANEL service; the tool's compact must respect it.
    const shared = mod.getSharedPanelService();
    const handle = shared.handle(session);
    handle.pin(top.sourceSeqs[0], 'keep via panel');

    const pinJson = await tool.execute({ action: 'candidates' }, exec);
    const pinnedCandidates = JSON.parse(pinJson);
    if (pinnedCandidates.candidates[0].sourceSeqs.includes(top.sourceSeqs[0])) {
      throw new Error('panel pin did not constrain the tool candidate');
    }
    // The refreshed top is a DIFFERENT run; compact THAT one.
    const fresh = pinnedCandidates.candidates[0];

    const compactJson = await record('tools: compact end-to-end', () =>
      tool.execute({
        action: 'compact',
        operationId: 'op-cc08-e2e',
        candidateId: fresh.candidateId, snapshotId: fresh.snapshotId, sourceSeqs: fresh.sourceSeqs,
        summary: {
          summary: 'Stage #11 finished: the long ask was answered, the acceptance criteria were met.',
          requirements: [{ origin: 'agent-inference', text: 'the long original ask with acceptance criteria' }],
        },
      }, exec)).value;
    const outcome = JSON.parse(compactJson);
    if (outcome.receipt.status !== 'committed' || outcome.receipt.durability !== 'confirmed') {
      throw new Error(`tool compact did not commit: ${compactJson.slice(0, 300)}`);
    }
    if (outcome.gain.passes !== true) throw new Error('gain gate unexpectedly failed');

    report.cases.e2e = {
      candidates: candidates.candidates.length,
      pinnedRun: fresh.sourceSeqs.join(','),
      receipt: { status: outcome.receipt.status, durability: outcome.receipt.durability, shadowed: outcome.receipt.shadowedSeqs },
      gain: { reclaimed: outcome.gain.reclaimed, ratio: Number(outcome.gain.ratio.toFixed(3)) },
    };
  }

  // ── 3: the rewrite-hash contract ────────────────────────────────────────
  {
    const fixturePath = path.join(OUT, 'cc08-rewrite-fixture.md');
    fs.mkdirSync(OUT, { recursive: true });
    const body = ['# 合同检验', '', '| ID | 工作包 | 依赖 | 产物及完成条件 |', '| --- | --- | --- | --- |', '| CC00 | 锁定 | 无 | 探针通过 |', ''].join('\r\n'); // CRLF on purpose
    fs.writeFileSync(fixturePath, body, 'utf8');
    const raw = fs.readFileSync(fixturePath, 'utf8');
    const engineStyle = crypto.createHash('sha256').update(String(raw || '').split(/\r?\n/).join('\n'), 'utf8').digest('hex');
    const parsed = mod.parseBlueprint(raw);
    if (engineStyle !== parsed.sourceHash) {
      throw new Error(`hash contract broken: engine ${engineStyle.slice(0, 12)} vs parser ${parsed.sourceHash.slice(0, 12)}`);
    }
    if (parsed.workItems.length !== 1 || parsed.workItems[0].workItemId !== 'CC00') {
      throw new Error('CRLF fixture parse wrong');
    }
    report.cases.rewriteHash = { agree: true, prefix: engineStyle.slice(0, 12), crlfSurvived: true };
  }

  // ── 4: deployment-surface assertions (source files) ──────────────────────
  {
    const preset = fs.readFileSync(path.join(FORGE_ROOT, 'preset.patch.yml'), 'utf8');
    const takesOver = preset.includes("name: '@dsh-external/dsh-forge-context'");
    const prunerOff = /tool-result-pruner[\s\S]{0,200}disabled:\s*true/.test(preset);
    if (!takesOver) throw new Error('preset does not take over the compaction owner');
    if (!prunerOff) throw new Error('preset does not disable the second trimmer');

    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8'));
    if (pkg.dsh && pkg.dsh.bundle) throw new Error('plugin package still declares a global bundle patch (preset-only scope violated)');

    report.cases.deployment = { takeover: takesOver, prunerDisabled: prunerOff, presetOnlyScope: true };
  }

  fs.writeFileSync(path.join(OUT, 'probe-cc08-ship.json'), JSON.stringify(report, null, 2));
  const failed = report.steps.filter((s) => !s.ok);
  console.log('── CC08 ship-readiness probe ──');
  console.log(`steps    : ${report.steps.length - failed.length}/${report.steps.length} ok`);
  for (const [name, value] of Object.entries(report.cases)) console.log(`${name.padEnd(12)}: ${JSON.stringify(value).slice(0, 220)}`);
  console.log(`report → scripts/out/probe-cc08-ship.json`);
  if (failed.length > 0) process.exit(1);
})().catch((err) => {
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'probe-cc08-ship.json'), JSON.stringify(report, null, 2));
  } catch { /* the exit code stays the signal */ }
  console.error(`probe failed: ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err}`);
  process.exit(1);
});
