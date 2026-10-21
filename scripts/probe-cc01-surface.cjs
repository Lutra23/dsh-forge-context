// CC01 probe: exact API surface the single-block transaction must call.
//
// CC00 fixed the SHAPE of the four-step commit. CC01 needs the exact SIGNATURES
// and semantics of the helpers that guard it (pairing, checkpoint source,
// cancellation, flush/persistence). Function bodies are dumped verbatim via
// Function.prototype.toString, because a signature read from a d.ts can lie
// about defaults and branches, while the shipped body cannot.
//
//   node scripts/run-probe.mjs cc01-surface
//
// Two outputs land in scripts/out/: `probe-cc01-surface.json` (machine-readable
// descriptors + verbatim bodies) and `probe-cc01-excerpts.txt` (line-numbered
// source excerpts for helpers that are NOT exported, so they can never appear in
// a descriptor dump).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { seam, seamDir, asarRead, ASAR_DSH } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const report = { generatedAt: new Date().toISOString(), sections: {} };

/** Full source text of a function, trimmed to a readable ceiling. */
function body(fn) {
  if (typeof fn !== 'function') return null;
  const text = Function.prototype.toString.call(fn);
  return text.length > 4000 ? `${text.slice(0, 4000)}\n/* …truncated */` : text;
}

function describe(label, value) {
  const d = { label, typeof: typeof value };
  if (typeof value === 'function') {
    d.name = value.name;
    d.arity = value.length;
    d.body = body(value);
  } else if (value && typeof value === 'object') {
    d.keys = Object.keys(value);
  } else {
    d.value = value;
  }
  return d;
}

/** Every exported name of a seam package, with a compact shape note. */
async function dumpExports(pkg) {
  const out = { package: pkg, ok: false };
  try {
    const mod = await seam(pkg);
    out.ok = true;
    out.exports = Object.keys(mod).sort();
    out.descriptors = Object.keys(mod)
      .sort()
      .map((k) => {
        const v = mod[k];
        if (typeof v === 'function') return `${k}: fn/${v.length}`;
        if (v && typeof v === 'object') return `${k}: obj{${Object.keys(v).slice(0, 12).join(',')}}`;
        return `${k}: ${typeof v} = ${String(v).slice(0, 60)}`;
      });
    out.raw = mod;
  } catch (err) {
    out.error = String(err && err.message ? err.message : err);
  }
  return out;
}

(async () => {
  // ── 1. which seam packages even exist for persistence / log / compaction ──
  const all = fs.readdirSync(path.join(ASAR_DSH, 'node_modules', '@deepseek-ai'));
  report.sections.packages = {
    total: all.length,
    relevant: all.filter((n) =>
      /compaction|persist|session|log|command|checkpoint|token|surface/i.test(n),
    ),
  };

  // ── 2. dsh-compaction: the guards CC01 must delegate to ──
  const compaction = await dumpExports('dsh-compaction');
  report.sections.compaction = { package: compaction.package, ok: compaction.ok, exports: compaction.exports };
  const C = compaction.raw || {};
  report.sections.compactionDescriptors = compaction.descriptors;
  report.sections.guards = [
    'toolPairingBalancedBefore',
    'toolPairingBalancedAfter',
    'compactCheckpointSource',
    'isCompactCheckpointSource',
    'CompactionId',
  ].map((k) => describe(k, C[k]));

  // ── 3. Session: is there a flush on the session object itself? ──
  const session = await dumpExports('dsh-session');
  report.sections.session = { ok: session.ok, exports: session.exports };
  report.sections.sessionDescriptors = session.descriptors;
  const S = session.raw || {};
  report.sections.sessionGuards = ['Session', 'createUserMessage', 'KNOWN_SESSION_EVENT_TYPES'].map(
    (k) => describe(k, S[k]),
  );
  if (S.Session && S.Session.prototype) {
    report.sections.sessionPrototype = Object.getOwnPropertyNames(S.Session.prototype).sort();
  }

  // ── 4. CompactionEngine: does the official engine already own the 4 steps? ──
  if (C.CompactionEngine && C.CompactionEngine.prototype) {
    report.sections.enginePrototype = Object.getOwnPropertyNames(C.CompactionEngine.prototype).sort();
    report.sections.engineMethods = Object.getOwnPropertyNames(C.CompactionEngine.prototype)
      .filter((n) => typeof C.CompactionEngine.prototype[n] === 'function')
      .map((n) => ({ name: n, arity: C.CompactionEngine.prototype[n].length, body: body(C.CompactionEngine.prototype[n]) }));
  }

  // ── 5. persistence: where does flush actually live? ──
  const persistNames = all.filter((n) => /persist/i.test(n));
  report.sections.persistence = [];
  for (const n of persistNames) {
    const d = await dumpExports(n);
    report.sections.persistence.push({ package: n, ok: d.ok, error: d.error, exports: d.exports, descriptors: d.descriptors });
  }

  // ── 6. look for flush-shaped symbols across the relevant packages ──
  const flushHits = [];
  for (const n of all) {
    if (!/compaction|persist|session|log/i.test(n)) continue;
    let text;
    try {
      text = asarRead(path.join('node_modules', '@deepseek-ai', n, 'lib', 'index.js'));
    } catch {
      continue;
    }
    const re = /(?:async\s+)?flush\w*\s*[(:=]/g;
    const names = new Set();
    let m;
    while ((m = re.exec(text))) names.add(m[0].replace(/[\s(:=\]]+$/, '').trim());
    if (names.size) flushHits.push({ package: n, flushSymbols: [...names].slice(0, 20) });
  }
  report.sections.flushSymbols = flushHits;

  // ── 7. source excerpts: internal helpers that are NOT exported, plus the real
  //       flush owner. Reading the shipped body is the only way to learn what
  //       `cutBalance(..., 0|1)` actually decides and what flush() waits on.
  const EXCERPTS = [
    ['dsh-compaction', /(?:function|const)\s+(cutBalance|balanceCache)\b|cutBalance\s*\(|balanceCache\s*\(/],
    ['dsh-session', /\bflush\b/],
    ['dsh-session-persistence', /\bflush|append|prepare|commit|close\b/],
    ['dsh-compaction-basic', /\bflush|compaction\/start|compaction\/summary|compaction\/end\b/],
  ];
  const lines = [];
  report.sections.excerpts = [];
  for (const [pkg, re] of EXCERPTS) {
    let text;
    try {
      text = asarRead(path.join('node_modules', '@deepseek-ai', pkg, 'lib', 'index.js'));
    } catch (err) {
      report.sections.excerpts.push({ package: pkg, error: String(err && err.message) });
      continue;
    }
    const all = text.split('\n');
    const hit = new Set();
    all.forEach((l, i) => {
      if (re.test(l)) for (let j = Math.max(0, i - 6); j <= Math.min(all.length - 1, i + 10); j++) hit.add(j);
    });
    const idx = [...hit].sort((a, b) => a - b);
    report.sections.excerpts.push({ package: pkg, lines: all.length, hitLines: idx.length });
    lines.push(`\n${'='.repeat(78)}\n== ${pkg}  (${all.length} lines, ${idx.length} in excerpt)\n${'='.repeat(78)}`);
    let prev = -99;
    for (const i of idx) {
      if (i !== prev + 1) lines.push('   ···');
      lines.push(`${String(i + 1).padStart(5)} | ${all[i]}`);
      prev = i;
    }
  }
  fs.writeFileSync(path.join(OUT, 'probe-cc01-excerpts.txt'), lines.join('\n'));

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc01-surface.json'), JSON.stringify(report, null, 2));

  // ── human-sized summary; the full report is on disk ──
  const s = report.sections;
  console.log('── CC01 surface probe ──');
  console.log('relevant packages :', s.packages.relevant.join(', '));
  console.log('compaction exports:', (s.compaction.exports || []).join(', '));
  console.log('session exports   :', (s.session.exports || []).join(', '));
  console.log('session prototype :', (s.sessionPrototype || []).join(', '));
  console.log('engine prototype  :', (s.enginePrototype || []).join(', '));
  console.log(
    'flush symbols     :',
    s.flushSymbols.map((h) => `${h.package}{${h.flushSymbols.join('|')}}`).join(' '),
  );
  console.log('report → scripts/out/probe-cc01-surface.json');
  console.log(
    'excepts → scripts/out/probe-cc01-excerpts.txt :',
    s.excerpts.map((e) => `${e.package}=${e.hitLines ?? 'ERR'}`).join(' '),
  );
})().catch((err) => {
  console.error('probe failed:', err);
  process.exit(1);
});
