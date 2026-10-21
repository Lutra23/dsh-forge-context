// CC00 probe 1/4 — capability & scope inventory of the INSTALLED host.
//
//   ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" --expose-internals probe-capabilities.cjs
//
// Answers, from the shipped bytes rather than from documentation:
//   * which seam packages exist and at what version
//   * the full KNOWN_SESSION_EVENT_TYPES allow-list (the append admission gate)
//   * the Session surface API (what a durable write can even look like)
//   * what the compaction seam exports (the service the plugin must own)
//   * what the v4 codec exports (the encode/restore path CC01 must use)
'use strict';

const { seam, seamVersion, ASAR_DSH } = require('./lib/kernel.cjs');

const SEAM_PACKAGES = [
  'dsh-session',
  'dsh-compaction',
  'dsh-llm',
  'dsh-tools',
  'dsh-token-meter',
  'dsh-session-projection',
  'dsh-session-format-v3-to-v4',
  'dsh-agent-loop',
  'dsh-agent',
  'dsh-agent-preset',
  'dsh-settings',
  'dsh-system-prompt',
  'dsh-app-boot',
  'cordis',
  'cordis-plugin-loader',
  'schemastery',
];

/** Own enumerable keys of an ES module namespace, minus the default. */
function named(mod) {
  return Object.keys(mod)
    .filter((k) => k !== 'default')
    .sort();
}

/** Prototype methods of a class, own + inherited down to Object. */
function methodsOf(klass) {
  const out = new Set();
  let proto = klass && klass.prototype;
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name !== 'constructor') out.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...out].sort();
}

async function probeModule(label, name, entry) {
  try {
    const mod = await seam(name, entry);
    return { label, package: name, ok: true, named: named(mod) };
  } catch (error) {
    return { label, package: name, ok: false, error: String(error && error.message) };
  }
}

(async () => {
  const report = { host: { asarDsh: ASAR_DSH, node: process.versions.node, electron: process.versions.electron }, packages: {}, modules: {}, eventTypes: null, session: null, codecRoundTrip: null };

  for (const name of SEAM_PACKAGES) report.packages[name] = seamVersion(name);

  report.modules.session = await probeModule('session', 'dsh-session');
  report.modules.compaction = await probeModule('compaction', 'dsh-compaction');
  report.modules.codec = await probeModule('codec', 'dsh-session-format-v3-to-v4');
  report.modules.llm = await probeModule('llm', 'dsh-llm');
  report.modules.tokenMeter = await probeModule('tokenMeter', 'dsh-token-meter');
  report.modules.projection = await probeModule('projection', 'dsh-session-projection');

  // The append admission gate. A durable write that names an event type outside
  // this list cannot survive a restart, so CC01's commit path is bounded by it.
  try {
    const session = await seam('dsh-session');
    report.eventTypes = [...session.KNOWN_SESSION_EVENT_TYPES].sort();
    report.session = {
      methods: methodsOf(session.Session),
      statics: Object.keys(session.Session).sort(),
      surfaceOpHelpers: named(session).filter((k) => /surface|replacement|pairing|balanced/i.test(k)),
    };
  } catch (error) {
    report.session = { error: String(error && error.message) };
  }

  // The codec is the ONLY sanctioned durable encoding; prove the two calls CC01
  // depends on exist by name before writing a transaction against them.
  try {
    const codecMod = await seam('dsh-session-format-v3-to-v4');
    const codec = codecMod.releasedV4SessionFormatCodec;
    report.codecRoundTrip = {
      encodeHeader: typeof codec.encodeHeader,
      encodeEvent: typeof codec.encodeEvent,
      createDecoder: typeof codec.createDecoder,
      restoreReleasedV4Artifact: typeof codecMod.restoreReleasedV4Artifact,
    };
  } catch (error) {
    report.codecRoundTrip = { error: String(error && error.message) };
  }

  console.log(JSON.stringify(report, null, 2));
})().catch((error) => {
  console.error(error && error.stack);
  process.exit(1);
});
