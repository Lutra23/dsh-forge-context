// CC01 probe, pass 2: the OFFICIAL compaction engine's seams.
//
// Pass 1 established that `dsh-compaction-basic` already owns the four-step
// transaction (compactSurfaceRegion). That turns CC01's core question from
// "how do I write this" into "which seam lets me supply the summary", because
// the design wants the AGENT to author the summary while the engine's own path
// calls an LLM summarizer.
//
// So this pass answers, from shipped bytes only:
//   1. what does the engine expose publicly (prototype + statics)?
//   2. which cordis events does the compaction stack dispatch, and at what point?
//   3. what exactly do the range/stability guards check?
//
//   node scripts/run-probe.mjs cc01-engine
//
// Outputs: `probe-cc01-engine.json` (event vocabulary + engine prototype bodies)
// and `probe-cc01-engine.txt` (line-numbered source excerpts for the range and
// stability guards, which are module-private and so never appear in a dump).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { seam, asarRead } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const lines = [];
const json = { generatedAt: new Date().toISOString(), packages: {}, events: {}, prototype: [] };

/** Pull line-numbered excerpts around every line matching `re`. */
function excerpt(pkg, re, before = 6, after = 14) {
  let text;
  try {
    text = asarRead(path.join('node_modules', '@deepseek-ai', pkg, 'lib', 'index.js'));
  } catch (err) {
    return { pkg, error: String(err && err.message) };
  }
  const all = text.split('\n');
  const hit = new Set();
  all.forEach((l, i) => {
    if (re.test(l)) for (let j = Math.max(0, i - before); j <= Math.min(all.length - 1, i + after); j++) hit.add(j);
  });
  const idx = [...hit].sort((a, b) => a - b);
  lines.push(`\n${'='.repeat(78)}\n== ${pkg}  (${all.length} lines, ${idx.length} shown)\n${'='.repeat(78)}`);
  let prev = -99;
  for (const i of idx) {
    if (i !== prev + 1) lines.push('   ···');
    lines.push(`${String(i + 1).padStart(5)} | ${all[i]}`);
    prev = i;
  }
  return { pkg, total: all.length, shown: idx.length };
}

(async () => {
  // ── 1. every 'compaction' cordis event name the stack dispatches ──
  //    This is the interception surface: a plugin can only join a phase that the
  //    engine actually dispatches, so the vocabulary is measured, not guessed.
  const EVENT_RE = /(?:ctx|this\.ctx)\.(waterfall|parallel|serial|emit|bail)\s*\(\s*[`"']([^`"']*compaction[^`"']*)[`"']/g;
  const events = new Map();
  const PKGS = ['dsh-compaction', 'dsh-compaction-basic', 'dsh-command-compact', 'dsh-session-checkpoint-policy'];
  for (const pkg of PKGS) {
    let text;
    try {
      text = asarRead(path.join('node_modules', '@deepseek-ai', pkg, 'lib', 'index.js'));
    } catch {
      continue;
    }
    let m;
    EVENT_RE.lastIndex = 0;
    while ((m = EVENT_RE.exec(text))) {
      const key = `${m[1]}:${m[2]}`;
      if (!events.has(key)) events.set(key, []);
      events.get(key).push(pkg);
    }
  }
  json.events = [...events].map(([k, v]) => ({ dispatch: k, packages: [...new Set(v)] }));

  // ── 2. what the engine exposes ──
  const mod = await seam('dsh-compaction-basic');
  const Eng = mod.BasicCompactionEngine;
  if (Eng) {
    const proto = Object.getOwnPropertyNames(Eng.prototype).sort();
    json.prototype = proto.map((n) => {
      const d = Object.getOwnPropertyDescriptor(Eng.prototype, n);
      if (typeof d.value !== 'function') return { name: n, kind: 'accessor-or-value' };
      const src = Function.prototype.toString.call(d.value);
      return { name: n, arity: d.value.length, body: src.length > 2500 ? `${src.slice(0, 2500)}\n/* …truncated */` : src };
    });
    json.statics = Object.getOwnPropertyNames(Eng).filter((n) => !['length', 'name', 'prototype'].includes(n));
  }
  const base = await seam('dsh-compaction');
  const Base = base.CompactionEngine;
  if (Base) {
    json.basePrototype = Object.getOwnPropertyNames(Base.prototype).sort();
    json.baseStatics = Object.getOwnPropertyNames(Base).filter((n) => !['length', 'name', 'prototype'].includes(n));
  }
  if (base.ManualCompactionError) {
    json.manualError = {
      arity: base.ManualCompactionError.length,
      body: Function.prototype.toString.call(base.ManualCompactionError),
    };
  }

  // ── 3. the guards CC01 must reuse rather than re-derive ──
  const RECIPES = [
    ['dsh-compaction-basic', /\bfunction\s+(selectCompactableRange|assertSelectedSpanStable|assertWholeSurfaceUnchanged|prepareCompaction|summarizeCompaction|completeCompaction|errorChain)\b/, 6, 34],
    ['dsh-compaction-basic', /\bsummarize\s*\(|compaction\/summarize|summarizer/i],
    // The transaction itself. Owner resolution and validation order live here
    // and nowhere else; the function is module-private, so an excerpt is the
    // only access. Wide window on purpose.
    ['dsh-compaction-basic', /\bfunction\s+(compactSurfaceRegion|validateSurfaceRegion)\b|assertNoActiveCompaction\s*\(/, 4, 70],
    ['dsh-compaction', /\bclass CompactionEngine\b|super\s*\(\s*ctx|extends Service|constructor\s*\(\s*ctx/],
    ['dsh-command-compact', /./],
    ['dsh-session-checkpoint-policy', /\bflush|session\/flush|barrier\b/],
  ];
  json.packages = RECIPES.map(([pkg, re, before, after]) => excerpt(pkg, re, before ?? 6, after ?? 14));

  // Prototype bodies are the primary evidence for how owner/stability are
  // chosen; they only exist on the class, so fold them into the readable file
  // rather than leaving them in a single-line JSON blob.
  lines.push(`\n${'='.repeat(78)}\n== BasicCompactionEngine.prototype (verbatim bodies)\n${'='.repeat(78)}`);
  for (const m of json.prototype) {
    lines.push(`\n--- ${m.name}/${m.arity ?? '-'} ---`);
    lines.push(m.body ?? `(${m.kind})`);
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc01-engine.json'), JSON.stringify(json, null, 2));
  fs.writeFileSync(path.join(OUT, 'probe-cc01-engine.txt'), lines.join('\n'));

  // ── compact summary; full material is on disk ──
  console.log('── CC01 engine probe ──');
  console.log('compaction events dispatched:');
  for (const e of json.events) console.log(`   ${e.dispatch.padEnd(38)} ${e.packages.join(',')}`);
  console.log('engine prototype:', json.prototype.map((p) => `${p.name}${p.arity === undefined ? '' : `/${p.arity}`}`).join(', '));
  console.log('engine statics  :', (json.statics || []).join(', ') || '(none)');
  console.log('base prototype  :', (json.basePrototype || []).join(', '));
  console.log('base statics    :', (json.baseStatics || []).join(', ') || '(none)');
  console.log('excerpts → scripts/out/probe-cc01-engine.txt');
})().catch((err) => {
  console.error('probe failed:', err);
  process.exit(1);
});
