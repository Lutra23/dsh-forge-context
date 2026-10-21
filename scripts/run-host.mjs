#!/usr/bin/env node
// Generic host-Node runner.
//
// `run-probe.mjs` is the curated evidence index: a fixed, named set of probes
// whose results are cited in docs/. This runner is the escape hatch for host
// work that is NOT evidence — build steps, type extraction, one-off
// measurement — which would otherwise pollute that index or tempt someone to
// reach for plain `node` (which cannot see into app.asar at all).
//
//   node scripts/run-host.mjs <script.cjs> [args...]
//
// The script runs with the installed Electron binary in Node mode and inherits
// stdio, so it can print freely.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DSH_EXE = process.env.DSH_EXE || 'D:\\DSH\\DeepSeek Harness.exe';

const [target, ...rest] = process.argv.slice(2);
if (!target) {
  console.error('usage: run-host.mjs <script.cjs> [args...]');
  process.exit(2);
}
const script = path.isAbsolute(target) ? target : path.join(HERE, target);
if (!existsSync(script)) {
  console.error(`script not found: ${script}`);
  process.exit(2);
}
if (!existsSync(DSH_EXE)) {
  console.error(`host binary not found: ${DSH_EXE} (set DSH_EXE)`);
  process.exit(2);
}

const result = spawnSync(DSH_EXE, ['--expose-internals', script, ...rest], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
});
process.exit(result.status ?? 1);
