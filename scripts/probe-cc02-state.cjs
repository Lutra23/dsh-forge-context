// CC02 probe: state adapters and protection against the real host.
//
// Every case runs the BUILT bundle (dist/index.js) against a real Session and
// the real running Forge engine. The fixtures are not invented shapes: the
// Todo carrier is what `lib/task-events.js` actually appends, and the Memo node
// is what `boundaries.js reconcileMemo` actually writes.
//
//   node scripts/run-probe.mjs cc02-state
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { seam, seamDir } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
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
  const {
    readContextSnapshot, computeProtection, buildStageIndex, falselyCompleted, haltedPreserved,
    assessEvidence, staleAgainstUserInput, staleAgainstSurface,
    handshake, readForgeLiveState, supportsContextSnapshot, candidateDataDirs,
  } = mod;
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
  await settle();

  const wrapWith = (type, msg) => (type === 'system/message'
    ? { turn: 1, step: 1, message: msg }
    : msg);

  /** A session carrying a Forge binding, a Todo mirror, a user input and a Memo node. */
  async function makeSession(id, options = {}) {
    const session = ctx.sessions.create(id, { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
    await settle();
    record(`${id}: turn/start`, () => session.append('turn/start', { turn: 1 }));
    record(`${id}: step/start`, () => session.append('step/start', { turn: 1, step: 1 }));
    record(`${id}: system/message`, () =>
      session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc02 probe')), { surfaceOp: 'append' }));
    record(`${id}: user/message U1`, () => session.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'U1 the real user asked for this work' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' }));
    // The host's own carrier: `lib/task-events.js appendTaskEvent`. Its writable
    // shape was read from that source and never measured here, so it is recorded
    // separately — a rejected append must surface as itself, not as a puzzling
    // downstream assertion failure.
    record(`${id}: todo/write + forge/task-boundary`, () => session.append('todo/write', {
      todos: options.todos ?? [
        { content: '#1 CC01 first work package', status: 'done' },
        { content: '#2 CC02 second work package', status: 'doing' },
        { content: '#3 CC03 third work package', status: 'pending' },
        { content: '#4 CC04 fourth work package', status: 'pending' },
        { content: '#5 CC05 fifth work package', status: 'pending' },
        { content: '#6 CC06 sixth work package', status: 'blocked' },
      ],
      forge: true,
      forgeEvent: {
        type: 'forge/task-boundary',
        data: options.boundary ?? {
          projectId: 'ptfyr', taskId: 11, activationId: 'act-cc02', revision: 2,
          text: '#2 CC02 second work package', bound: true, bindingRevision: 3,
        },
      },
    }));
    let memoSeq = null;
    if (options.memo !== false) {
      const r = record(`${id}: memo-recall snapshot`, () => session.append('user/message', {
        id: 'memo-cc02', role: 'user',
        content: [{ type: 'text', text: 'retrieved memory snapshot for boundary bk-cc02' }],
        source: { kind: 'memo-recall', form: 'boundary-snapshot', version: 1, boundaryKey: 'bk-cc02' },
      }, { surfaceOp: 'append' }));
      memoSeq = r.ok ? r.value.seq : null;
    }
    record(`${id}: assistant/message`, () => session.append('assistant/message', {
      turn: 1, step: 1,
      message: { ...llm.createAssistantMessage({ content: [{ type: 'text', text: 'A1 working on it' }] }),
        source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [], usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }, { surfaceOp: 'append' }));
    return { session, memoSeq };
  }

  // ── A06: a compaction must not upgrade Todo states ───────────────────────
  {
    const { session } = await makeSession('cc02-a06');
    const snap = readContextSnapshot(session);
    const index = buildStageIndex(snap);
    // The attempted falsification: the same list, but everything reads done.
    const upgraded = buildStageIndex({
      ...snap,
      todos: { state: 'known', value: snap.todos.value.map((t) => ({ ...t, status: 'done' })) },
    });
    report.cases.a06 = {
      counts: index.items.reduce((acc, i) => { acc[i.stage] = (acc[i.stage] ?? 0) + 1; return acc; }, {}),
      current: index.current && { id: index.current.id, status: index.current.status },
      collapsible: index.items.filter((i) => i.collapsible).map((i) => i.id),
      halted: index.halted.map((i) => ({ id: i.id, status: i.status })),
      detectedUpgrades: falselyCompleted(index, upgraded),
      haltedPreservedAfterUpgrade: haltedPreserved(index, upgraded),
    };
  }

  // ── A07: advance keeps ids and dependencies ──────────────────────────────
  {
    const { session } = await makeSession('cc02-a07', {
      todos: [
        { content: '#1 CC01 first work package', status: 'done' },
        { content: '#2 CC02 second work package', status: 'doing' },
        { content: '#3 CC03 third work package', status: 'pending' },
      ],
    });
    const before = buildStageIndex(readContextSnapshot(session));
    // Advance: #2 accepted, #3 started, and the boundary moves with it.
    session.append('todo/write', {
      todos: [
        { content: '#1 CC01 first work package', status: 'done' },
        { content: '#2 CC02 second work package', status: 'done' },
        { content: '#3 CC03 third work package', status: 'doing' },
      ],
      forge: true,
      forgeEvent: { type: 'forge/task-boundary', data: {
        projectId: 'ptfyr', taskId: 12, activationId: 'act-cc03', revision: 5,
        text: '#3 CC03 third work package', bound: true, bindingRevision: 3,
      } },
    });
    const after = buildStageIndex(readContextSnapshot(session));
    report.cases.a07 = {
      beforeCurrent: before.current && { id: before.current.id, status: before.current.status },
      afterCurrent: after.current && { id: after.current.id, status: after.current.status },
      idsPreserved: JSON.stringify(before.items.map((i) => i.id)) === JSON.stringify(after.items.map((i) => i.id)),
      newlyCollapsible: after.items.filter((i) => i.collapsible).map((i) => i.id),
      // #2 was legitimately accepted by this advance. Declaring it must yield an
      // empty result, which is what makes the A06 call (no expectation, five
      // ids returned) discriminating rather than merely noisy.
      falselyCompleted: falselyCompleted(before, after, [2]),
    };
  }

  // ── A08 / A09: what actually revokes a pending proposal ──────────────────
  {
    const { session } = await makeSession('cc02-a08');
    const before = readContextSnapshot(session);

    // (a) A new Todo alone must NOT replace the user requirement (§4.3).
    const afterTodo = (() => {
      session.append('todo/write', {
        todos: [{ content: '#1 CC01 first work package', status: 'done' }], forge: true,
        forgeEvent: { type: 'forge/task-boundary', data: {
          projectId: 'ptfyr', taskId: 11, activationId: 'act-cc02', revision: 2,
          text: '#2', bound: true, bindingRevision: 3 } },
      });
      return readContextSnapshot(session);
    })();

    // (b) A real user message must revoke it.
    session.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'U2 actually please change the requirement' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    const afterUser = readContextSnapshot(session);

    // (c) A Memo injection is user-role but is NOT a user requirement.
    session.append('user/message', {
      id: 'memo-cc02-2', role: 'user', content: [{ type: 'text', text: 'another memory snapshot' }],
      source: { kind: 'memo-recall', form: 'boundary-snapshot', version: 1, boundaryKey: 'bk-cc02' },
    }, { surfaceOp: 'append' });
    const afterMemo = readContextSnapshot(session);

    report.cases.a08 = {
      userAdmissionSeq: before.userAdmissionSeq,
      staleAfterTodoOnly: staleAgainstUserInput(before, afterTodo),
      staleAfterRealUser: staleAgainstUserInput(afterTodo, afterUser),
      staleAfterMemoInjection: staleAgainstUserInput(afterUser, afterMemo),
      surfaceStaleAfterMemo: staleAgainstSurface(afterUser, afterMemo),
    };
  }

  // ── A10: Memo retirement is in-band, and retired snapshots lose protection ─
  {
    const { session, memoSeq } = await makeSession('cc02-a10');
    const live = readContextSnapshot(session);
    const protLive = computeProtection(session, live);

    // `boundaries.js retire()`: a surface replacement carrying the retired kind.
    session.append('user/message', {
      id: 'memo-cc02-retired', role: 'user',
      content: [{ type: 'text', text: '此处的旧记忆快照已失效。' }],
      source: { kind: 'memo-recall-retired', form: 'retired' },
    }, { surfaceOp: { op: 'replace', startSeq: memoSeq, endSeq: memoSeq }, sourceEventSeqs: [memoSeq] });

    const after = readContextSnapshot(session);
    const protAfter = computeProtection(session, after);
    const memoStillOnSurface = [...session.surface.nodes].includes(memoSeq);

    report.cases.a10 = {
      liveMemo: live.memo,
      liveProtectedReasons: protLive.entries.find((e) => e.seq === memoSeq)?.reasons ?? null,
      memoStillOnSurface,
      afterMemo: after.memo,
      retiredSeqProtectedAfter: protAfter.seqs.has(memoSeq),
      surfaceGrew: session.surface.nodes.length,
    };
  }

  // ── A18: evidence validity after the artefact changed ────────────────────
  {
    const refs = [
      { taskId: 11, kind: 'file', path: 'C:/artifacts/unchanged.ts', contentHash: 'aaa' },
      { taskId: 11, kind: 'file', path: 'C:/artifacts/changed.ts', contentHash: 'bbb' },
      { taskId: 11, kind: 'file', path: 'C:/artifacts/gone.ts', contentHash: 'ccc' },
      { taskId: 11, kind: 'file', path: 'C:/artifacts/nohash.ts' },
    ];
    const reader = (p) => p.endsWith('unchanged.ts') ? 'aaa' : p.endsWith('changed.ts') ? 'ZZZ' : null;
    report.cases.a18 = assessEvidence(refs, reader).map((a) => ({
      path: a.ref.path, validity: a.validity, detail: a.detail,
    }));
  }

  // ── A23: degradation is explicit, and never spawns a competitor ──────────
  {
    const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cc02-'));
    const deadDir = path.join(tmp, 'dead'); fs.mkdirSync(deadDir, { recursive: true });
    // A manifest for a port nothing listens on.
    fs.writeFileSync(path.join(deadDir, 'engine.json'), JSON.stringify({
      origin: 'http://127.0.0.1:1', key: 'x'.repeat(64), pid: 999999,
      protocolVersion: 2, pluginVersion: 'fake', engineInstanceId: 'fake',
    }));
    const oldDir = path.join(tmp, 'old'); fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'engine.json'), JSON.stringify({
      origin: 'http://127.0.0.1:2', key: 'y'.repeat(64), pid: 1,
      protocolVersion: 1, pluginVersion: 'ancient', engineInstanceId: 'ancient',
    }));
    const emptyDir = path.join(tmp, 'empty'); fs.mkdirSync(emptyDir, { recursive: true });

    const calls = [];
    const fakeFetch = (url, init) => {
      calls.push(String(url));
      const body = JSON.parse(init.body);
      const cap = body.method === 'revision'
        ? { protocolVersion: 2, taskPolicy: 1, flowLock: 1 }
        : null;
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => cap === null
          ? { ok: false, error: 'FORBIDDEN: session is bound to a project outside this scope' }
          : { ok: true, result: { revision: 'r1', capabilities: cap } },
      });
    };

    // The candidate chain falls back to the profile directory, which on this
    // machine holds the LIVE engine — so an "empty" data dir still resolved to a
    // running daemon and the case measured nothing it claimed to. Isolating the
    // chain is what makes these three cases mean what they say.
    const isolated = async (fn) => {
      const savedProfile = process.env.DSH_PROFILE_DIR;
      const savedData = process.env.PF_DATA_DIR;
      delete process.env.DSH_PROFILE_DIR;
      delete process.env.PF_DATA_DIR;
      try { return await fn(); } finally {
        if (savedProfile !== undefined) process.env.DSH_PROFILE_DIR = savedProfile;
        if (savedData !== undefined) process.env.PF_DATA_DIR = savedData;
      }
    };
    const noData = await isolated(() => handshake({ dataDir: emptyDir, fetchImpl: fakeFetch, timeoutMs: 300 }));
    const oldProto = await isolated(() => handshake({ dataDir: oldDir, fetchImpl: fakeFetch, timeoutMs: 300 }));
    // A dead port must be tried with the REAL fetch. The injected stub ignores
    // the URL and answers success unconditionally, so it would "reach" a port
    // nothing listens on and report a healthy engine.
    const dead = await isolated(() => handshake({ dataDir: deadDir, timeoutMs: 800 }));
    report.cases.a23Isolation = { note: 'noManifest/oldProtocol/deadPort ran with the profile fallback removed' };
    const okNoSnap = await handshake({
      dataDir: emptyDir, timeoutMs: 300,
      fetchImpl: () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, result: { revision: 'r', capabilities: { protocolVersion: 2, taskPolicy: 1, flowLock: 1 } } }) }),
    });

    // Scope refusal must be `unavailable`, never `absent`.
    let scopeRefusal = null;
    if (okNoSnap.state === 'known') {
      const st = await readForgeLiveState(okNoSnap.value, 'session-not-mine', { fetchImpl: fakeFetch, timeoutMs: 300 });
      scopeRefusal = st;
    }

    // The REAL engine, discovered the way the plugin discovers it.
    const real = await handshake({ timeoutMs: 1500 });
    let realLive = null;
    if (real.state === 'known') {
      realLive = await readForgeLiveState(real.value, 'session-80b18c15-0d92-417d-b620-f3ff3e7a9f41', { timeoutMs: 1500 });
    }

    report.cases.a23 = {
      candidateDataDirs: candidateDataDirs({ dataDir: emptyDir }),
      profileDir: process.env.DSH_PROFILE_DIR ?? null,
      noManifest: noData,
      oldProtocol: oldProto,
      deadPort: dead,
      supportsContextSnapshotOnOldEngine: okNoSnap.state === 'known' ? supportsContextSnapshot(okNoSnap.value) : null,
      scopeRefusal,
      real: real.state === 'known'
        ? { pluginVersion: real.value.manifest.pluginVersion, capabilities: real.value.capabilities }
        : real,
      realLive,
    };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc02-state.json'), JSON.stringify(report, null, 2));

  const c = report.cases;
  console.log('── CC02 state probe ──');
  const fails = report.steps.filter((s) => !s.ok);
  console.log(`steps    : ${report.steps.length - fails.length}/${report.steps.length} ok`);
  for (const f of fails) console.log(`   FAIL ${f.step}: ${f.error}`);
  for (const key of ['a06', 'a07', 'a08', 'a10', 'a18']) {
    console.log(`${key.padEnd(9)}:`, JSON.stringify(c[key]));
  }
  console.log('a23      :', JSON.stringify({
    profileDir: c.a23.profileDir,
    noManifest: c.a23.noManifest,
    oldProtocol: c.a23.oldProtocol,
    deadPort: c.a23.deadPort,
    oldEngineSupportsSnapshot: c.a23.supportsContextSnapshotOnOldEngine,
    scopeRefusal: c.a23.scopeRefusal,
    real: c.a23.real,
    realLive: c.a23.realLive,
  }));
  console.log('report → scripts/out/probe-cc02-state.json');
})().catch((err) => {
  console.error('probe failed:', err);
  process.exit(1);
});
