// CC00: shared loader for the INSTALLED DSH kernel (0.2.0-rc.2).
//
// Every probe in this directory runs against the real host, never a stand-in:
//
//   ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" --expose-internals <script>
//
// The @deepseek-ai/* seam packages live INSIDE app.asar, so they are reachable
// only from Electron's own Node (plain pwsh get a "path not found"). Never
// resolve them from node_modules: whatever sits there is a devDep copy, and the
// whole point of CC00 is to measure the SHIPPED bytes.
'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ASAR_DSH = process.env.DSH_KERNEL_ROOT || process.env.DSH_ASAR_DSH || 'D:/DSH/DSH Desktop/resources/app';
const SEAM = path.join(ASAR_DSH, 'node_modules', '@deepseek-ai');

/** Absolute path (native separators) of a seam package root. */
function seamDir(name) {
  return path.join(SEAM, name);
}

/** file:// URL for a seam package entry; import() needs the URL form. */
function seamUrl(name, entry = 'lib/index.js') {
  return pathToFileURL(path.join(SEAM, name, entry)).href;
}

/** import a seam package from the installed host. */
function seam(name, entry) {
  return import(seamUrl(name, entry));
}

/** Read a file inside app.asar as UTF-8 (Electron's fs understands asar paths). */
function asarRead(rel) {
  return require('node:fs').readFileSync(path.join(ASAR_DSH, rel), 'utf8');
}

/** Version string of an installed seam package, or null when unreadable. */
function seamVersion(name) {
  try {
    return JSON.parse(asarRead(path.join('node_modules', '@deepseek-ai', name, 'package.json'))).version;
  } catch {
    return null;
  }
}

module.exports = { ASAR_DSH, SEAM, seamDir, seamUrl, seam, asarRead, seamVersion };
