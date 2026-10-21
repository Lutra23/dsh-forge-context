// Extract the OFFICIAL type declarations out of app.asar into ./types.
//
// Why this exists: this package declares the seam packages as peerDependencies
// and ships no node_modules of its own, so `tsc` has nothing to resolve
// `@deepseek-ai/*` against. The two obvious escapes are both worse:
//
//   * hand-authored ambient stubs — they can drift from the kernel and then
//     silently bless a call the host would reject at runtime. That is the exact
//     failure mode this project keeps refusing to accept.
//   * installing the seam packages from a registry — whatever lands there is a
//     different build from the 0.2.0-rc.2 bytes actually shipped, so the
//     typecheck would validate against something this machine never runs.
//
// So the declarations are copied from the running host, subpath `exports`
// included, and `tsconfig.paths` points at them. Types only: no `.js` is
// copied, nothing is bundled, and the runtime still resolves the real seams.
//
//   node scripts/run-host.mjs sync-seam-types.cjs [pkg...]
//
// NOTE ON THE WALK: this deliberately never asks the filesystem whether a path
// is a directory. Electron's asar shim honours neither
// `readdirSync(withFileTypes).isDirectory()` nor `statSync().isDirectory()` —
// both report false for asar directories (the `fs.Stats` deprecation warning
// on stderr is that shim). An earlier version of this script used them and
// copied exactly one file per package while reporting success. Paths come from
// the package's own `exports` map instead, which is both reliable and more
// precise than a blind tree walk.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ASAR_DSH } = require('./lib/kernel.cjs');

const SEAM = path.join(ASAR_DSH, 'node_modules', '@deepseek-ai');
const OUT_ROOT = path.join(__dirname, '..', 'types', '@deepseek-ai');

const SEEDS = process.argv.slice(2).length > 0
  ? process.argv.slice(2)
  : ['cordis', 'dsh-compaction', 'dsh-compaction-basic', 'dsh-llm', 'dsh-session',
     'dsh-session-projection', 'dsh-session-format-v3-to-v4', 'dsh-token-meter', 'dsh-tools'];

/** Every `types` target declared by a package.json, as package-relative paths. */
function declaredTypes(pkgJson) {
  const found = new Set();
  const add = (value) => {
    if (typeof value !== 'string' || !value.endsWith('.d.ts') || value.includes('*')) return;
    found.add(value.replace(/^\.\//, '').replace(/^\/+/, ''));
  };
  add(pkgJson.types);
  add(pkgJson.typings);
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (typeof node.types === 'string') add(node.types);
    for (const value of Object.values(node)) walk(value);
  };
  walk(pkgJson.exports);
  return [...found];
}

/** Import specifiers appearing in a declaration file. */
function importsOf(text) {
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]);
}

const copied = new Map();     // pkg -> [relativePaths]
const problems = [];
const seenPkgs = new Set();
const queue = [...SEEDS];

/** Copy one file plus, recursively, whatever it imports. */
function copyFile(pkg, rel) {
  const src = path.join(SEAM, pkg, rel);
  let text;
  try {
    text = fs.readFileSync(src, 'utf8');
  } catch (err) {
    // A bare ENOENT cannot distinguish "this package ships no declarations"
    // from "the path was composed wrongly". List what the directory actually
    // holds so the run diagnoses itself instead of sending the reader hunting.
    let siblings = '(unreadable)';
    try {
      siblings = fs.readdirSync(path.dirname(src)).join(', ') || '(empty)';
    } catch { /* keep the placeholder */ }
    problems.push(`${pkg}/${rel}: ${String(err && err.code)} | dir has: ${siblings}`);
    return;
  }
  const dest = path.join(OUT_ROOT, pkg, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text);
  const list = copied.get(pkg) ?? [];
  if (!list.includes(rel)) list.push(rel);
  copied.set(pkg, list);

  for (const spec of importsOf(text)) {
    if (spec.startsWith('.')) {
      // `./invariant.js` in a declaration resolves to `./invariant.d.ts`.
      const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
        .replace(/\.js$/, '.d.ts');
      if (next.endsWith('.d.ts') && !list.includes(next)) copyFile(pkg, next);
    } else {
      const m = /^@deepseek-ai\/([a-z0-9][a-z0-9-]*)/.exec(spec);
      if (m !== null && !seenPkgs.has(m[1])) queue.push(m[1]);
    }
  }
}

while (queue.length > 0) {
  const pkg = queue.shift();
  if (seenPkgs.has(pkg)) continue;
  seenPkgs.add(pkg);

  const pkgPath = path.join(SEAM, pkg, 'package.json');
  let pkgJson;
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    problems.push(`${pkg}: package.json ${String(err && err.code)}`);
    continue;
  }
  // The published package.json is copied verbatim so subpath resolution keeps
  // working through the real `exports` map rather than a hand-written alias.
  const destPkg = path.join(OUT_ROOT, pkg, 'package.json');
  fs.mkdirSync(path.dirname(destPkg), { recursive: true });
  fs.copyFileSync(pkgPath, destPkg);

  const entries = declaredTypes(pkgJson);
  if (entries.length === 0) { problems.push(`${pkg}: no types target in package.json`); continue; }
  for (const rel of entries) copyFile(pkg, rel);
}

const rows = [...copied].sort((a, b) => b[1].length - a[1].length);
console.log('── seam type extraction ──');
console.log(`source: ${SEAM}`);
console.log(`dest  : ${OUT_ROOT}`);
console.log(`packages copied: ${rows.length}`);
for (const [pkg, list] of rows) console.log(`   ${pkg.padEnd(32)} ${String(list.length).padStart(3)} d.ts`);
const total = rows.reduce((n, [, list]) => n + list.length, 0);
console.log(`total declaration files: ${total}`);
if (problems.length > 0) {
  console.log('problems:');
  for (const p of problems) console.log(`   ${p}`);
}
