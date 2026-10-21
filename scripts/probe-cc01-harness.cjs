// CC01 harness feasibility probe.
//
// The CC01 design carries two items explicitly marked "must be settled by
// measurement, never by reasoning":
//   a) can `compactRegion` (owner=current-turn, stability=whole-surface) survive
//      an agent-authored summary that returns without a network await?
//   b) does the operationId ledger rebuild from the session log alone?
// Neither can be answered without running the REAL engine against a REAL
// Session. So the first question is a feasibility one: can `BasicCompactionEngine`
// be instantiated in an offline fixture at all?
//
// Its `inject` is ["llm", "tokenMeter", "sessions"]. A subclass that overrides
// `summarize()` no longer needs `llm`, but `tokenMeter` and `sessions.flush`
// must be genuine — a stubbed meter would make every pricing decision fiction
// and the resulting "evidence" worthless.
//
// This probe therefore attempts the wiring step by step and reports where it
// breaks, rather than failing as a whole. A failed step is the finding.
//
//   node scripts/run-probe.mjs cc01-harness
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { seam } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const steps = [];
const imports = {};

/** Record one attempt without letting it abort the probe. */
async function step(name, fn) {
  try {
    const value = await fn();
    steps.push({ name, ok: true, note: value === undefined ? undefined : String(value).slice(0, 400) });
    return { ok: true, value };
  } catch (err) {
    steps.push({ name, ok: false, error: String((err && err.stack) || err).slice(0, 900) });
    return { ok: false };
  }
}

(async () => {
  // ── Phase A: what is even importable, and under which name ──
  const PKGS = ['cordis', 'dsh-session', 'dsh-session-projection', 'dsh-token-meter', 'dsh-compaction-basic', 'dsh-compaction', 'dsh-llm'];
  for (const pkg of PKGS) {
    const r = await step(`import ${pkg}`, async () => {
      const m = await seam(pkg);
      return Object.keys(m).sort().join(', ');
    });
    if (r.ok) imports[pkg] = r.value;
  }

  // Does the shipped seam carry its own type declarations? This decides the
  // whole typecheck strategy: real contracts on disk, or hand-authored stubs
  // that could drift from the kernel and silently bless a wrong call.
  await step('seam layout / d.ts availability', () => {
    const root = path.join(process.env.DSH_ASAR_DSH || 'D:/DSH/resources/app.asar/dsh', 'node_modules', '@deepseek-ai', 'dsh-compaction');
    const fsx = require('node:fs');
    return `dsh-compaction root[${fsx.readdirSync(root).join(', ')}] lib[${fsx.readdirSync(path.join(root, 'lib')).slice(0, 30).join(', ')}]`;
  });
  await step('seam package.json types field', () => {
    const fsx = require('node:fs');
    const root = path.join(process.env.DSH_ASAR_DSH || 'D:/DSH/resources/app.asar/dsh', 'node_modules', '@deepseek-ai', 'dsh-compaction');
    const pkg = JSON.parse(fsx.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return JSON.stringify({ types: pkg.types, typings: pkg.typings, main: pkg.main, exports: pkg.exports });
  });

  const cordis = imports.cordis === undefined ? null : await seam('cordis').catch(() => null);
  const dshSession = await seam('dsh-session').catch(() => null);
  const meterMod = await seam('dsh-token-meter').catch(() => null);
  const basic = await seam('dsh-compaction-basic').catch(() => null);
  const projMod = await seam('dsh-session-projection').catch(() => null);

  // ── Phase B: wire a standalone cordis Context ──
  let ctx = null;
  await step('new Context()', () => {
    const Ctor = cordis && (cordis.Context || (cordis.default && cordis.default.Context));
    if (typeof Ctor !== 'function') throw new Error(`no Context export; saw: ${Object.keys(cordis || {}).join(',')}`);
    ctx = new Ctor();
    return `Context ready, has plugin=${typeof ctx.plugin}`;
  });

  if (ctx) {
    // The services must come from their own plugin registrations, so that
    // `ctx.get(name)` resolves through the real cordis service table.
    for (const [pkg, mod, label] of [
      ['dsh-session', dshSession, 'SessionStore'],
      ['dsh-session-projection', projMod, null],
      ['dsh-token-meter', meterMod, null],
      ['dsh-compaction-basic', basic, 'BasicCompactionEngine'],
    ]) {
      if (!mod) continue;
      await step(`ctx.plugin(${pkg})`, async () => {
        const candidates = label && mod[label]
          ? [[label, mod[label]]]
          : Object.entries(mod).filter(([, v]) => typeof v === 'function' && /^[A-Z]/.test(v.name || ''));
        if (candidates.length === 0) throw new Error('no plugin-shaped export (function with capitalized name)');
        const errors = [];
        for (const [name, fn] of candidates) {
          try {
            await ctx.plugin(fn);
            return `plugged ${name}`;
          } catch (err) {
            errors.push(`${name}: ${String(err && err.message).slice(0, 120)}`);
          }
        }
        throw new Error(errors.join(' | '));
      });
    }
    // cordis gates a plugin on its `inject` list: an unmet dependency leaves the
    // plugin PENDING, so `ctx.plugin()` resolving proves nothing about whether
    // the service exists. Drive the lifecycle, then re-resolve.
    await step('ctx.start()', async () => {
      if (typeof ctx.start !== 'function') throw new Error('no ctx.start on this Context');
      await ctx.start();
      return 'started';
    });

    await step('resolve services (after start)', () => {
      const names = ['sessions', 'tokenMeter', 'compaction', 'sessionPersistence', 'llm'];
      return names.map((n) => `${n}=${ctx.get(n) === undefined ? 'MISSING' : 'ok'}`).join(' ');
    });

    // Which package actually registers `tokenMeter`, and is it a Service at all?
    await step('TokenMeter shape', () => {
      const T = meterMod && meterMod.TokenMeter;
      if (typeof T !== 'function') throw new Error('no TokenMeter export');
      const src = Function.prototype.toString.call(T);
      return `extends=${/extends\s+(\w+)/.exec(src)?.[1] ?? '(none)'} | ${src.slice(0, 320).replace(/\s+/g, ' ')}`;
    });
    await step('TokenMeter statics', () => {
      const T = meterMod && meterMod.TokenMeter;
      return Object.getOwnPropertyNames(T)
        .filter((n) => !['length', 'name', 'prototype'].includes(n))
        .map((n) => `${n}=${JSON.stringify(T[n])?.slice(0, 120)}`)
        .join(' ');
    });
  }

  // ── Phase C: the shape of a Session plus the store's flush contract ──
  if (dshSession && dshSession.SessionStore) {
    await step('SessionStore.prototype', () =>
      Object.getOwnPropertyNames(dshSession.SessionStore.prototype).sort().join(', '),
    );
    // Method bodies, not a d.ts: the store owns the session lifecycle and
    // `flush` is the durability barrier the whole CC01 design hangs on.
    const P = dshSession.SessionStore.prototype;
    const bodies = ['create', 'prepare', 'enter', 'flush', 'liveEntryFor', 'announce']
      .filter((n) => typeof P[n] === 'function')
      .map((n) => `\n${'─'.repeat(70)}\n--- SessionStore.prototype.${n}/${P[n].length} ---\n${Function.prototype.toString.call(P[n])}`)
      .join('\n');
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'probe-cc01-store.txt'), bodies);
    await step('SessionStore bodies', () => `${bodies.length} chars → scripts/out/probe-cc01-store.txt`);
  }
  if (dshSession && dshSession.Session) {
    await step('Session arity', () => `Session.length=${dshSession.Session.length}`);
  }
  // Where does a user message come from? CC00's transaction probe used it, so it
  // exists somewhere in the seam; this records the owner rather than repeating
  // a remembered import path.
  for (const pkg of ['dsh-llm', 'dsh-session', 'dsh-agent']) {
    const m = await seam(pkg).catch(() => null);
    if (!m) continue;
    const hit = Object.keys(m).filter((k) => /createUserMessage|UserMessage|messageFactory/i.test(k));
    if (hit.length) steps.push({ name: `user-message factory in ${pkg}`, ok: true, note: hit.join(', ') });
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(
    path.join(OUT, 'probe-cc01-harness.json'),
    JSON.stringify({ generatedAt: new Date().toISOString(), imports, steps }, null, 2),
  );

  console.log('── CC01 harness feasibility ──');
  for (const s of steps) {
    console.log(`${s.ok ? ' ok ' : 'FAIL'}  ${s.name}${s.ok ? (s.note ? ` → ${s.note}` : '') : ''}`);
    if (!s.ok) console.log(`        ${s.error.split('\n')[0]}`);
  }
  const failed = steps.filter((s) => !s.ok).length;
  console.log(`\n${steps.length - failed}/${steps.length} steps ok; report → scripts/out/probe-cc01-harness.json`);
})().catch((err) => {
  console.error('probe failed:', err);
  process.exit(1);
});
