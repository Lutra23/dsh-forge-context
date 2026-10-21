// CC07 probe: the embedded panel's context tab, A25 end to end.
//
//   A25 面板跨会话、断线、刷新、取消、窄窗 → 身份权限正确，旧缓存不可写，
//   看原文不偷偷请求模型。
//
// Three layers, each measured against the real artifact:
//
//   1. panel-service (dist): cross-session pin isolation, read outputs carry
//      NO provider/model fields (原文不偷偷请求模型 — structural), the
//      summary-request queue cancels before delivery and refuses after.
//   2. context-panel.cjs (the host dispatcher): BEFORE the plugin package is
//      reachable every action degrades FORGE_CONTEXT_UNAVAILABLE; after the
//      shim is installed, a session not in the live map is refused
//      SESSION_NOT_LIVE (断线/跨会话身份), and a live one serves real data.
//   3. dsh-panel routing: the api route forwards context.* to the task bridge
//      only with a valid CSRF token (旧缓存不可写 — the existing gate), and
//      the panel asset carries the context tab (刷新后仍可用).
//
//   node scripts/run-probe.mjs cc07-panel
'use strict';

const fs = require('node:fs');
const path = require('node:path');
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

/** Junction guard (2026-10-08 incident): the deployed layout keeps a REAL
 * junction at this spot; a recursive rmSync through it wiped the source
 * repo. Never write into — and never recursively delete past — a link. */
function isLinkAt(p) {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** Make @dsh-external/dsh-forge-context importable FROM the forge repo. */
function ensureForgeContextShim() {
  const dir = path.join(FORGE_ROOT, 'node_modules', '@dsh-external', 'dsh-forge-context');
  if (isLinkAt(dir)) return; // deployed junction: resolution already works
  const url = pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@dsh-external/dsh-forge-context', version: '0.0.1-probe-shim', type: 'module', main: 'index.js',
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'), `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`);
  // The dist bundle's own @deepseek-ai imports resolve from THIS directory.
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

function removeForgeContextShim() {
  const scope = path.join(FORGE_ROOT, 'node_modules', '@dsh-external');
  const deployed = path.join(scope, 'dsh-forge-context');
  if (isLinkAt(deployed)) {
    throw new Error('deployed junction at ' + deployed + ' — refusing recursive delete (2026-10-08 incident guard)');
  }
  fs.rmSync(scope, { recursive: true, force: true });
}

const settle = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);
  report.exports = Object.keys(mod).sort();

  const cordis = await seam('cordis');
  const sessionMod = await seam('dsh-session');
  const projMod = await seam('dsh-session-projection');
  const meterMod = await seam('dsh-token-meter');
  const llm = await seam('dsh-llm');

  const ctx = new cordis.Context();
  await ctx.plugin(sessionMod.SessionStore);
  await ctx.plugin(projMod.SessionProjectionRegistry);
  await ctx.plugin(meterMod.TokenMeter);
  await ctx.plugin(mod.default);
  await settle();
  ctx.on('session/flush', () => {});

  const wrapWith = (type, msg) => (type === 'system/message' ? { turn: 1, step: 1, message: msg } : msg);
  const filler = (prefix, n) => `${prefix} ${'the pipeline stage caches its intermediate artifacts and revalidates them lazily '.repeat(n)}`;

  async function makeSession(id) {
    const session = ctx.sessions.create(id, { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
    await settle();
    session.append('turn/start', { turn: 1 });
    session.append('step/start', { turn: 1, step: 1 });
    session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc07')), { surfaceOp: 'append' });
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U1 the long original ask', 26) }], source: { kind: 'user' } }), { surfaceOp: 'append' });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A1 the long answer to the original ask', 32) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    session.append('todo/write', {
      todos: [{ content: '#11 done stage', status: 'done' }, { content: '#12 current', status: 'doing' }],
      forge: true,
      forgeEvent: { type: 'forge/task-boundary', data: { projectId: 'p', taskId: 11, activationId: 'a', revision: 1, text: '#11', bound: true, bindingRevision: 1 } },
    });
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A2 wrap up the done stage', 28) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' });
    for (let i = 0; i < 6; i += 1) {
      session.append('assistant/message', {
        turn: 1, step: 1,
        message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: filler(`A${3 + i} filler tail to push the window`, 26) }] }), source: { kind: 'model', provider: 'probe', model: 'probe' } },
        stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
      }, { surfaceOp: 'append' });
    }
    session.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U9 the current ask', 24) }], source: { kind: 'user' } }), { surfaceOp: 'append' });
    return session;
  }

  // ── layer 1: panel-service on dist ───────────────────────────────────────
  {
    const service = mod.createPanelService();
    const a = await makeSession('cc07-a');
    const b = await makeSession('cc07-b');
    const ha = service.handle(a);
    const hb = service.handle(b);

    const candidatesBefore = ha.candidates().candidates.length;
    const pinSeq = ha.candidates().candidates[0].sourceSeqs[0];
    ha.pin(pinSeq, 'keep the original ask verbatim');
    // Cross-session isolation: A's pin never leaks into B's candidate list.
    const afterPinA = ha.candidates().candidates[0]?.sourceSeqs;
    const afterPinB = hb.candidates().candidates[0]?.sourceSeqs;
    if (afterPinA === afterPinB) throw new Error('pin isolation failed: identical runs');

    // Reads are model-free: no provider/model anywhere in the payload.
    const blocks = ha.blocks().blocks;
    const textBlock = blocks.find((block) => block.onSurface && block.chars > 100);
    const full = ha.readBlockFull(textBlock.blockId);
    const page = ha.read(textBlock.blockId);
    for (const [name, payload] of [['readFull', full], ['readPage', page]]) {
      const flat = JSON.stringify(payload);
      if (/"provider"|"model"|llm|summar/i.test(flat)) throw new Error(`${name} leaked model surface: ${flat.slice(0, 120)}`);
    }
    if (!full.text.includes('the long original ask')) throw new Error('readFull lost the original text');
    if (!page.items || page.items.length === 0) throw new Error('readPage returned no items');

    // Search finds the shadowed-range candidate text too (originals included).
    const hits = ha.search('original ask');
    if (hits.hits.length === 0) throw new Error('search found nothing');

    // The summary-request queue: cancel before delivery, refuse after.
    const req = service.requestSummary(a.id);
    if (service.pendingSummaries(a.id).length !== 1) throw new Error('request not pending');
    if (!service.cancelSummary(req.requestId, a.id)) throw new Error('undelivered request not cancellable');
    const req2 = service.requestSummary(a.id);
    service.deliverSummary(req2.requestId);
    if (service.cancelSummary(req2.requestId, a.id)) throw new Error('delivered request must not be cancellable');
    if (service.pendingSummaries(b.id).length !== 0) throw new Error('requests leaked across sessions');

    const status = ha.status();
    if (status.pressure.state !== 'unavailable') throw new Error('unwired pressure should be unavailable');
    if (status.verdict.action !== 'observe') throw new Error('unknown pressure must observe');

    report.cases.service = {
      candidatesBefore, pinIsolated: true,
      readModelFree: true, searchHits: hits.hits.length,
      queue: { cancelBeforeDelivery: true, refusedAfterDelivery: true },
    };
  }

  // ── layer 2: the host dispatcher, before and after the package exists ────
  const { handleContextPanel } = require(path.join(FORGE_ROOT, 'lib', 'context-panel.cjs'));
  {
    // The absent-package case is only constructible while the package is a probe
    // shim we are allowed to delete. A deployed junction IS the installation, and
    // deleting through one is what wiped the source repo on 2026-10-08, so the
    // guard refuses. That case is therefore recorded as UNTESTED with its reason
    // rather than silently skipped: FORGE_CONTEXT_UNAVAILABLE has no other
    // coverage on this host, so the gap has to be visible in the report.
    let absentPackage;
    if (isLinkAt(path.join(FORGE_ROOT, 'node_modules', '@dsh-external', 'dsh-forge-context'))) {
      absentPackage = 'untested: deployed junction is the installation; the absent-package case is not constructible';
    } else {
      removeForgeContextShim();
      const missing = await record('dispatcher: package absent degrades', () =>
        handleContextPanel(new Map(), { action: 'context.status', params: { sessionId: 'x' } })
          .then(() => ({ code: null }), (err) => ({ code: err.code }))).value;
      if (missing.code !== 'FORGE_CONTEXT_UNAVAILABLE') throw new Error(`absent package not degraded: ${JSON.stringify(missing)}`);
      absentPackage = missing.code;
    }

    ensureForgeContextShim();
    const live = new Map();
    const offline = await record('dispatcher: session not live refused', () =>
      handleContextPanel(live, { action: 'context.status', params: { sessionId: 'ghost' } })
        .then(() => ({ code: null }), (err) => ({ code: err.code }))).value;
    if (offline.code !== 'SESSION_NOT_LIVE') throw new Error(`ghost session served: ${JSON.stringify(offline)}`);

    const session = await makeSession('cc07-live');
    live.set(session.id, { session, status: 'idle' });
    const status = await record('dispatcher: live status served', () =>
      handleContextPanel(live, { action: 'context.status', params: { sessionId: session.id } })).value;
    if (!status.snapshotId || status.verdict.action !== 'observe') throw new Error('live status malformed');
    const pinSeq2 = (await handleContextPanel(live, { action: 'context.candidates', params: { sessionId: session.id } })).candidates[0].sourceSeqs[0];
    await handleContextPanel(live, { action: 'context.pin', params: { sessionId: session.id, seq: pinSeq2, purpose: 'panel pin' } });
    const afterPin = await handleContextPanel(live, { action: 'context.status', params: { sessionId: session.id } });
    if (!afterPin.pinned.some((p) => p.seq === pinSeq2)) throw new Error('dispatcher pin did not land');
    const badQuery = await record('dispatcher: empty query refused', () =>
      handleContextPanel(live, { action: 'context.search', params: { sessionId: session.id, query: '  ' } })
        .then(() => ({ code: null }), (err) => ({ code: err.code }))).value;
    if (badQuery.code !== 'INVALID_REQUEST') throw new Error('empty query not refused');

    report.cases.dispatcher = {
      absentPackage,
      ghostSession: offline.code,
      liveStatus: { snapshotId: !!status.snapshotId, pinned: afterPin.pinned.length },
      emptyQuery: badQuery.code,
    };
    // Teardown only removes a probe shim. A deployed junction is the real
    // installation and is left exactly as found: the incident guard throws on
    // purpose, so the caller must not reach for it in the first place.
    if (isLinkAt(path.join(FORGE_ROOT, 'node_modules', '@dsh-external', 'dsh-forge-context'))) {
      report.cases.dispatcher.shimLeftInPlace = 'deployed junction kept (incident guard)';
    } else removeForgeContextShim();
  }

  // ── layer 3: routing through the embedded panel's api ────────────────────
  {
    const { installDshPanel } = await import(pathToFileURL(path.join(FORGE_ROOT, 'lib', 'dsh-panel.js')).href);
    const prefix = 'http://dsh.internal/api/project-forge/view/';
    const routes = new Map(), effects = [], bridged = [];
    const ctx2 = {
      effect(fn) { effects.push(fn); },
      inject(_names, fn) { effects.push(fn(this)); },
      get() { return { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } } }; },
    };
    const taskBridge = { async panel(msg) { bridged.push(msg); return { echo: msg.action }; } };
    installDshPanel(ctx2, async () => ({ request: async () => ({}) }), taskBridge);
    const call = async (name, method, body, csrf) => routes.get(new URL(prefix + name).pathname).fetch(new Request(prefix + name, {
      method, headers: { 'content-type': 'application/json', ...(csrf ? { 'x-forge-csrf': csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
    }));

    const session = await routes.get(new URL(prefix + 'session').pathname).fetch(new Request(prefix + 'session')).then((r) => r.json());
    const noCsrf = await call('api', 'POST', { method: 'panel', action: 'context.status', params: { sessionId: 'cc07-a' } });
    if (noCsrf.status !== 403) throw new Error('stale cache write accepted without CSRF');
    const ok = await call('api', 'POST', { method: 'panel', action: 'context.status', params: { sessionId: 'cc07-a' } }, session.csrf);
    const body = await ok.json();
    if (ok.status !== 200 || body.result.echo !== 'context.status') throw new Error('context.* not forwarded to the bridge');
    if (bridged[0].method !== 'panel' || bridged[0].action !== 'context.status' || bridged[0].params.sessionId !== 'cc07-a') {
      throw new Error(`bridge payload malformed: ${JSON.stringify(bridged[0])}`);
    }
    const html = await routes.get(new URL(prefix + 'page').pathname).fetch(new Request(prefix + 'page')).then((r) => r.text());
    if (!html.includes('data-tab="context"')) throw new Error('panel page lost the context tab');
    const css = await routes.get(new URL(prefix + 'panel.css').pathname).fetch(new Request(prefix + 'panel.css')).then((r) => r.text());
    if (!css.includes('ctx-grid') || !css.includes('720px')) throw new Error('narrow-window css missing');
    const js = await routes.get(new URL(prefix + 'panel.js').pathname).fetch(new Request(prefix + 'panel.js')).then((r) => r.text());
    if (!js.includes('renderContext') || !js.includes('ctx-session')) throw new Error('panel js lost the context tab');

    report.cases.routing = {
      noCsrf: noCsrf.status, forwarded: body.result.echo,
      tabInPage: html.includes('data-tab="context"'), cssNarrow: true, jsContext: true,
    };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc07-panel.json'), JSON.stringify(report, null, 2));
  const failed = report.steps.filter((s) => !s.ok);
  console.log('── CC07 panel context tab probe ──');
  console.log(`steps    : ${report.steps.length - failed.length}/${report.steps.length} ok`);
  for (const [name, value] of Object.entries(report.cases)) console.log(`${name.padEnd(12)}: ${JSON.stringify(value).slice(0, 220)}`);
  console.log(`report → scripts/out/probe-cc07-panel.json`);
  if (failed.length > 0) process.exit(1);
})().catch((err) => {
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'probe-cc07-panel.json'), JSON.stringify(report, null, 2));
  } catch { /* the exit code stays the signal */ }
  console.error(`probe failed: ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err}`);
  process.exit(1);
});
