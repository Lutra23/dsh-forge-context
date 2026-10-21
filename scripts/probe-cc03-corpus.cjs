// CC03 probe 1/2 -- what the real corpus on this machine actually contains.
//
//   ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" probe-cc03-corpus.cjs [sessionsRoot]
//
// CC03 has to index session originals, search them, and page long ones back.
// Before writing any of that, three questions have to be answered from real
// logs rather than from the blueprint's prose:
//
//   1. Which content block types exist? The blueprint says "图片和文件保留官方
//      附件引用及元数据", which presumes attachment blocks exist and have a
//      known shape. The CC00 single-session catalogue saw only
//      reasoning/text/tool-call, so the attachment shape is NOT yet measured.
//      A corpus scan over every session is what turns that presumption into a
//      fact -- or into "this host has never written one", which is a different
//      and equally important answer, because then any attachment handling I
//      write is unverifiable here.
//
//   2. What do `compaction/*` events really look like? CC03 must walk from a
//      summary back down to the originals it shadowed. probe-cc01-commit
//      proved `shadowedSeqs` rides on `compaction/summary`, but only for the
//      fixture it built. A real compacted session is the independent check.
//
//   3. How long is a long message here, really? The budget rules in blueprint
//      §7.2 (1200 tokens / ~4000 chars per page, char-offset splitting) are
//      only meaningful against the observed size distribution. If nothing on
//      this host exceeds one page, A13's "单条 100KB" case is purely synthetic
//      and must be LABELLED synthetic rather than reported as a real recovery.
//
// The report is written to scripts/out/probe-cc03-corpus.json; stdout stays a
// short summary. Nothing here is a pass/fail gate -- this probe measures.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { findSessionLogs, readSessionLog, loadCodec } = require('./lib/session-log.cjs');

const OUT_DIR = path.join(__dirname, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });

const DEFAULT_ROOT = 'C:/Users/szou5/.dsh/sessions';

const keysOf = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).sort() : null);
/** A bounded, readable preview; never the whole body, this is a shape report. */
function preview(value, max = 160) {
  const s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s === undefined) return null;
  return s.length > max ? s.slice(0, max) + '…' : s;
}

(async () => {
  const root = process.argv[2] || DEFAULT_ROOT;
  const logs = findSessionLogs(root);
  const { known } = await loadCodec();

  const report = {
    generatedAt: new Date().toISOString(),
    root,
    sessionsFound: logs.length,
    decoded: 0,
    undecoded: [],
    // Which log generation each session directory offered, and which one won.
    // Without this, choosing the wrong filename is invisible: every session
    // still "exists", the files still decompress, and the only symptom is that
    // the corpus is quietly the wrong one.
    logGenerations: {},
    multiGenerationDirs: [],
    tornTails: 0,
    totals: { events: 0, bytes: 0 },
    eventTypes: {},
    // Content-block inventory. `keySets` is a SET of distinct key signatures,
    // not a union: two blocks of the same `type` with different keys are two
    // shapes, and collapsing them would hide exactly the attachment variant I
    // am looking for.
    blockTypes: {},
    compactionEvents: [],
    textSizes: { sampled: 0, maxChars: 0, over4000: 0, over100k: 0, top: [] },
    sessionsWithCompaction: [],
    // Events the plugin could read text out of, versus events that only carry
    // structure. This is the index coverage question in one line.
    readableByType: {},
  };

  for (const entry of logs) {
    const logPath = entry.path;
    const log = await readSessionLog(logPath);
    const sessionId = entry.sessionId;
    report.totals.bytes += log.bytes;
    if (log.tornStart !== null) report.tornTails++;
    report.logGenerations[entry.logFile] = (report.logGenerations[entry.logFile] || 0) + 1;
    if (entry.variants.length > 1) report.multiGenerationDirs.push({ sessionId, variants: entry.variants, chosen: entry.logFile });
    if (!log.decode.ok) {
      report.undecoded.push({ sessionId, logFile: entry.logFile, bytes: log.bytes, error: log.decode.error });
      continue;
    }
    report.decoded++;
    report.totals.events += log.events.length;

    const hasCompaction = [];
    for (const event of log.events) {
      report.eventTypes[event.type] = (report.eventTypes[event.type] || 0) + 1;
      if (event.type.startsWith('compaction/')) {
        hasCompaction.push(event.seq);
        if (report.compactionEvents.length < 12) {
          report.compactionEvents.push({
            sessionId,
            seq: event.seq,
            type: event.type,
            surfaceOp: event.surfaceOp ?? null,
            dataKeys: keysOf(event.data),
            data: Object.fromEntries(
              Object.entries(event.data || {}).map(([k, v]) => [k, preview(v, 240)]),
            ),
          });
        }
      }

      // Content blocks: walk every message-bearing event, whatever its type.
      // Keying off `assistant/message` alone would miss a tool result or any
      // future carrier, and the attachment question is precisely "where else".
      const message = event.data && event.data.message;
      const content = message && message.content;
      let readable = false;
      if (Array.isArray(content)) {
        for (const block of content) {
          const type = (block && block.type) || '(untyped)';
          const entry = (report.blockTypes[type] ||= { count: 0, keySets: {}, roles: {}, sampleSeqs: [] });
          entry.count++;
          const sig = (keysOf(block) || []).join(',');
          entry.keySets[sig] = (entry.keySets[sig] || 0) + 1;
          if (message.role) entry.roles[message.role] = (entry.roles[message.role] || 0) + 1;
          if (entry.sampleSeqs.length < 3) entry.sampleSeqs.push({ sessionId, seq: event.seq });
          if (typeof block.text === 'string') {
            readable = true;
            report.textSizes.sampled++;
            const n = block.text.length;
            if (n > report.textSizes.maxChars) report.textSizes.maxChars = n;
            if (n > 4000) report.textSizes.over4000++;
            if (n > 100000) report.textSizes.over100k++;
            report.textSizes.top.push({ sessionId, seq: event.seq, type, chars: n });
          }
        }
      }
      if (readable) report.readableByType[event.type] = (report.readableByType[event.type] || 0) + 1;
    }
    if (hasCompaction.length) report.sessionsWithCompaction.push({ sessionId, seqs: hasCompaction });
  }

  report.textSizes.top.sort((a, b) => b.chars - a.chars);
  report.textSizes.top = report.textSizes.top.slice(0, 15);
  // Distinct key signatures per block type, flattened for readability.
  for (const entry of Object.values(report.blockTypes)) {
    entry.keySignatures = Object.entries(entry.keySets).map(([sig, count]) => ({ keys: sig ? sig.split(',') : [], count }));
    delete entry.keySets;
  }

  report.knownEventTypes = [...known];
  report.unknownEventTypes = Object.keys(report.eventTypes).filter((t) => !known.has(t));

  const outFile = path.join(OUT_DIR, 'probe-cc03-corpus.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    report: 'scripts/out/probe-cc03-corpus.json',
    sessionsFound: report.sessionsFound,
    decoded: report.decoded,
    undecoded: report.undecoded.length,
    logGenerations: report.logGenerations,
    multiGenerationDirs: report.multiGenerationDirs.length,
    tornTails: report.tornTails,
    events: report.totals.events,
    blockTypes: Object.fromEntries(Object.entries(report.blockTypes).map(([k, v]) => [k, v.count])),
    sessionsWithCompaction: report.sessionsWithCompaction.length,
    maxTextChars: report.textSizes.maxChars,
    over4000: report.textSizes.over4000,
    unknownEventTypes: report.unknownEventTypes,
  }, null, 1));
})().catch((error) => {
  console.error(error && error.stack);
  process.exit(1);
});
