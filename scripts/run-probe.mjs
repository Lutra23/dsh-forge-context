#!/usr/bin/env node
// Probe runner: the seam packages live INSIDE app.asar, so every probe must be
// executed by the installed Electron binary in Node mode. Plain `node` cannot
// even see the paths, and pwsh cannot read into the asar at all.
//
//   node scripts/run-probe.mjs <capabilities|transaction|log-shape> [args...]
//
// Env:
//   DSH_EXE       override the host binary (default the installed 0.2.0-rc.2)
//   DSH_ASAR_DSH  override the in-asar kernel root (consumed by lib/kernel.cjs)
//
// stdio is inherited on purpose: the probe writes its machine-readable report to
// scripts/out/, and only a human-sized summary to stdout, so nothing valuable
// depends on capturing this process's pipes.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_EXE = process.env.DSH_EXE || 'D:\\DSH\\DeepSeek Harness.exe';

// name → script. A probe that is not listed here cannot be run, so this map is
// the owner of the probe surface.
const PROBES = {
  capabilities: 'probe-capabilities.cjs',
  transaction: 'probe-transaction.cjs',
  'log-shape': 'probe-log-shape.cjs',
  'cc01-surface': 'probe-cc01-surface.cjs',
  'cc01-engine': 'probe-cc01-engine.cjs',
  'cc01-harness': 'probe-cc01-harness.cjs',
  'cc01-commit': 'probe-cc01-commit.cjs',
  'cc01-implement': 'probe-cc01-implement.cjs',
  'cc02-state': 'probe-cc02-state.cjs',
  'cc03-corpus': 'probe-cc03-corpus.cjs',
  'cc03-history': 'probe-cc03-history.cjs',
  'cc04-tools': 'probe-cc04-tools.cjs',
  'cc05-blueprints': 'probe-cc05-blueprints.cjs',
  'cc06-flow': 'probe-cc06-flow.cjs',
  'cc07-panel': 'probe-cc07-panel.cjs',
  'cc08-ship': 'probe-cc08-ship.cjs',
  'user-messages': 'probe-user-messages.cjs',
};

// What each probe has actually measured on this host. Printed with the usage
// text so the index of evidence is one command away, not buried in a doc.
const WHAT = {
  capabilities: 'seam inventory, versions, scope, event-type whitelist',
  transaction: 'shape matrix (4 types x 6 forms x 5 gates) + 4-step commit',
  'log-shape': 'real session log: frames, decode chain, event data shapes',
  'cc01-surface': 'CC01 guards: tool pairing, checkpoint source, flush owner',
  'user-messages': 'U1-U3: user-message enumeration, candidate embedding, post-compaction recovery',
};

const [name, ...rest] = process.argv.slice(2);
if (!name || !PROBES[name]) {
  console.error('usage: run-probe.mjs <probe> [args...]\n');
  for (const key of Object.keys(PROBES)) console.error(`  ${key.padEnd(14)} ${WHAT[key]}`);
  process.exit(2);
}
if (!existsSync(DSH_EXE)) {
  console.error(`host binary not found: ${DSH_EXE} (set DSH_EXE)`);
  process.exit(2);
}

const script = path.join(HERE, PROBES[name]);
const result = spawnSync(DSH_EXE, ['--expose-internals', script, ...rest], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
process.exit(result.status ?? 1);
