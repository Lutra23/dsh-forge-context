// probe-ship-verify: deployment-state assertions for @dsh-external/dsh-forge-context.
//
// Run AFTER the junction/link/shim steps and BEFORE restarting the App:
//   node scripts/verify-deployment.cjs
//
// This is not a functional probe (those are scripts/probe-cc*.cjs). It asserts
// the *filesystem shape* the host's ResolutionRouter needs, exactly as reverse-
// engineered from asar `@deepseek-ai/dsh-app-boot`:
//
//   chain A (compaction row, preset assembly):
//     resolveBundleDir -> packageDirFromAnchor(profile package.json, name)
//     -> physical hit at profiles/<p>/node_modules/@dsh-external/dsh-forge-context (junction)
//     -> dist loads INSIDE the profiles tree -> routeScoped(profile layer, active)
//     -> dist's bare '@deepseek-ai/*' peers: no physical candidate under the
//        profile prefix (seam shims must be gone) -> entries[installation] -> asar.
//
//   chain B (context-panel.cjs / host-tools.cjs dynamic import, linked layer):
//     parent = <forge repo>/lib/*.cjs inside linkedRoots (junction realPath)
//     -> routeLinked: entries has the name (profile closure BFS over bundle
//        manifests' deps+peers, physically resolvable at the forge-repo
//        node_modules junction) and readPeerNames(forge repo) hits the peer
//        declaration -> interception; dist realpath normalizes into the
//        dsh-forge-context linkedRoot, whose own peerDependencies then route
//        '@deepseek-ai/*' to the asar installation entries.
//
// Every assertion below maps to one line of that contract. Exit 0 = all green.

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const crypto = require('node:crypto');

const HOME = process.env.USERPROFILE || require('node:os').homedir();
const PROFILE = path.join(HOME, '.dsh', 'profiles', 'desktop');
const WORK = 'C:\\Users\\szou5\\Desktop\\code\\work';
const PKG = path.join(WORK, 'dsh-forge-context');
const FORGE = path.join(WORK, 'dsh-project-forge');
const ASAR_FILES = path.join(WORK, '_asar-research', 'asar-files.json');
const DIST_HASH = 'ea4212dccf3c3df84874f341dd92f7fa69921f00a69e6acc68f3c3d5f1eec743';

let pass = 0, fail = 0;
function ok(cond, label, detail) {
  if (cond) { pass++; console.log(`  ok   ${label}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${label}${detail ? ' — ' + detail : ''}`); }
}
function hash(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function isJunctionTo(p, target) {
  const st = fs.lstatSync(p);
  if (!st.isSymbolicLink()) return false;
  const t = fs.readlinkSync(p);
  return path.resolve(path.dirname(p), t).toLowerCase() === path.resolve(target).toLowerCase();
}

console.log('[1] profile-side junction (chain A entry)');
{
  const j = path.join(PROFILE, 'node_modules', '@dsh-external', 'dsh-forge-context');
  ok(fs.existsSync(path.join(j, 'package.json')), 'junction dir readable (package.json exists)');
  ok(isJunctionTo(j, PKG), 'is a junction to the source repo', fs.readlinkSync(j));
  ok(fs.existsSync(path.join(j, 'dist', 'index.js')), 'dist/index.js reachable through junction');
  ok(hash(path.join(j, 'dist', 'index.js')) === DIST_HASH, 'dist hash matches BUILD-MANIFEST');
  const manifest = JSON.parse(fs.readFileSync(path.join(PROFILE, 'package.json'), 'utf8'));
  ok(manifest.dependencies['@dsh-external/dsh-forge-context'] === 'link:C:/Users/szou5/Desktop/code/work/dsh-forge-context',
    'profile manifest declares link: dependency (installedProfilePackageNames)');
}

console.log('[2] compaction-row resolution (packageDirFromAnchor semantics)');
{
  const req = createRequire(path.join(PROFILE, 'package.json'));
  const paths = req.resolve.paths('@dsh-external/dsh-forge-context') || [];
  let hit;
  for (const sp of paths) {
    const cand = path.join(sp, '@dsh-external', 'dsh-forge-context');
    if (fs.existsSync(path.join(cand, 'package.json'))) { hit = cand; break; }
  }
  ok(hit !== undefined, 'first physical hit along profile anchor paths', hit);
  ok(hit !== undefined && hit.toLowerCase().startsWith(PROFILE.toLowerCase() + path.sep),
    'hit is inside the profile node_modules (nearest layer, not asar)');
}

console.log('[3] forge-side junction + peer declaration (chain B)');
{
  const j = path.join(FORGE, 'node_modules', '@dsh-external', 'dsh-forge-context');
  ok(isJunctionTo(j, PKG), 'forge repo node_modules junction to source repo', fs.existsSync(j) ? fs.readlinkSync(j) : '(missing)');
  ok(fs.existsSync(path.join(j, 'dist', 'index.js')), 'dist reachable through forge-side junction');
  ok(hash(path.join(j, 'dist', 'index.js')) === DIST_HASH, 'same dist bytes (single source of truth)');
  const fm = JSON.parse(fs.readFileSync(path.join(FORGE, 'package.json'), 'utf8'));
  ok(fm.peerDependencies['@dsh-external/dsh-forge-context'] !== undefined,
    'forge manifest declares the peer (closure BFS + routeLinked readPeerNames)');
  // routeLinked physical-candidate simulation from the dispatcher's own file:
  const anchor = path.join(FORGE, 'lib', 'context-panel.cjs');
  const req = createRequire(anchor);
  const paths = req.resolve.paths('@dsh-external/dsh-forge-context') || [];
  let hit;
  for (const sp of paths) {
    const cand = path.join(sp, '@dsh-external', 'dsh-forge-context');
    if (fs.existsSync(path.join(cand, 'package.json'))) { hit = cand; break; }
  }
  ok(hit !== undefined, 'dispatcher anchor finds a physical candidate', hit);
}

console.log('[4] linkedRoot normalization (chain B peers interception)');
{
  const profJ = path.join(PROFILE, 'node_modules', '@dsh-external', 'dsh-forge-context');
  const real = fs.realpathSync(path.join(profJ, 'dist', 'index.js'));
  ok(real.toLowerCase().startsWith(PKG.toLowerCase() + path.sep),
    'dist realpath normalizes into the linkedRoot (profile junction realPath)', real);
  const fm = JSON.parse(fs.readFileSync(path.join(PKG, 'package.json'), 'utf8'));
  const peers = new Set(Object.keys(fm.peerDependencies || {}));
  for (const need of ['@deepseek-ai/cordis', '@deepseek-ai/dsh-compaction', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-session-format-v3-to-v4',
    '@deepseek-ai/dsh-token-meter', '@deepseek-ai/dsh-tools']) {
    ok(peers.has(need), `peer declared: ${need}`);
  }
}

console.log('[5] seam shims cleared (chain A must not be shadowed)');
{
  ok(!fs.existsSync(path.join(PKG, 'node_modules', '@deepseek-ai')),
    'probe seam shims gone from dsh-forge-context/node_modules/@deepseek-ai');
  const profAi = path.join(PROFILE, 'node_modules', '@deepseek-ai');
  const present = fs.existsSync(profAi) ? fs.readdirSync(profAi) : [];
  ok(!present.includes('dsh-compaction') && !present.includes('dsh-compaction-basic'),
    'no kernel shadow in profile node_modules/@deepseek-ai', present.join(',') || '(empty)');
}

console.log('[6] interception targets exist inside app.asar');
{
  let files = [];
  try { files = JSON.parse(fs.readFileSync(ASAR_FILES, 'utf8')).files.map((f) => f.path); } catch { /* fall through */ }
  if (files.length === 0) {
    console.log('  skip asar-files.json unavailable');
  } else {
    const has = (p) => files.some((f) => f.replace(/\//g, path.sep) === p.replace(/\//g, path.sep));
    ok(has('dsh/node_modules/@deepseek-ai/dsh-compaction/package.json'), 'asar has dsh-compaction');
    ok(has('dsh/node_modules/@deepseek-ai/dsh-compaction-basic/package.json'), 'asar has dsh-compaction-basic');
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
