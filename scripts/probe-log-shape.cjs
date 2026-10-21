// CC00 probe 3/4 — what REAL 0.2.0-rc.2 session logs actually contain.
//
//   ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" probe-log-shape.cjs <session.v4.jsonl.zstd>
//
// Synthetic fixtures prove what the host ACCEPTS. A real log proves what the
// host WRITES, and the two are not the same question: the transaction probe
// found that a fabricated assistant/message in the shape the real log uses
// ("{turn,step,message}") is refused by the Session SEED validator unless the
// message carries a model source. This probe settles such questions from a log
// the host produced itself, and it validates that log through the OFFICIAL
// decoder on the way in — so "the file parses" and "the official reader accepts
// it" are measured separately.
//
// zstd framing: session logs are written as a sequence of independent frames,
// so they must be scanned frame by frame; a live session can also leave one torn
// trailing frame, which is reported rather than thrown.
'use strict';

const fs = require('node:fs');
const zlib = require('node:zlib');
const path = require('node:path');
const { seam } = require('./lib/kernel.cjs');

const OUT_DIR = path.join(__dirname, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });

const ZSTD_MAGIC = 4247762216;
/** Locate every complete zstd frame; report a torn tail instead of exploding. */
function scanZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) return { frames, tornStart: start };
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error('bad magic at ' + offset);
    offset += 4;
    if (offset === buf.length) return { frames, tornStart: start };
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error('reserved bit at ' + (offset - 1));
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start };
      const h = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (h & 1) !== 0;
      const blockType = (h >>> 1) & 3;
      const blockSize = h >>> 3;
      if (blockType === 3) throw new Error('reserved block type at ' + (offset - 3));
      offset += blockType === 1 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (checksum) offset += 4;
    frames.push({ start, end: offset });
  }
  return { frames };
}

const keysOf = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : null);

(async () => {
  const logPath = process.argv[2];
  if (!logPath) throw new Error('usage: probe-log-shape.cjs <session.v4.jsonl.zstd>');
  const typeFilter = process.argv[3] ? new Set(process.argv[3].split(',')) : null;

  const { KNOWN_SESSION_EVENT_TYPES } = await seam('dsh-session');
  const codecMod = await seam('dsh-session-format-v3-to-v4');
  const { releasedV4SessionFormatCodec: codec, restoreReleasedV4Artifact } = codecMod;

  const raw = fs.readFileSync(logPath);
  const { frames, tornStart } = scanZstdFrames(raw);
  let text = '';
  for (const f of frames) text += zlib.zstdDecompressSync(raw.subarray(f.start, f.end)).toString('utf8');
  const lines = text.split('\n').filter(Boolean);
  const rows = lines.map((line, i) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      return { __parseError: String(error.message), __line: i };
    }
  });
  const [headerRow, ...eventRows] = rows;

  // Official decode path: the same reader a restart uses.
  const decode = { ok: false };
  let events = [];
  try {
    const decoder = codec.createDecoder(headerRow);
    const collected = [];
    const context = { emitEvent: (e) => collected.push(e), emitRun: () => { throw new Error('unexpected stream run'); } };
    for (const row of eventRows) decoder.decodeRow(row, context);
    const inherited = decoder.finish(context);
    const artifact = restoreReleasedV4Artifact({ header: decoder.header, inheritedEventCount: inherited, events: collected }, KNOWN_SESSION_EVENT_TYPES);
    events = artifact.events;
    decode.ok = true;
    decode.headerId = artifact.header && artifact.header.id;
    decode.version = artifact.header && artifact.header.version;
  } catch (error) {
    decode.error = String(error && error.message);
  }

  // Shape catalogue, built from the DECODED events (not the raw rows) so the
  // report describes the semantic event the rest of the plugin will see.
  const catalogue = {};
  for (const event of events) {
    if (typeFilter && !typeFilter.has(event.type)) continue;
    const entry = (catalogue[event.type] ||= { count: 0, dataKeys: new Set(), rowKeys: new Set(), samples: [] });
    entry.count++;
    for (const k of keysOf(event) || []) entry.rowKeys.add(k);
    for (const k of keysOf(event.data) || []) entry.dataKeys.add(k);
    if (entry.samples.length < 2) {
      const sample = { seq: event.seq, dataKeys: keysOf(event.data) };
      if (event.data && event.data.message) {
        sample.messageKeys = keysOf(event.data.message);
        sample.messageRole = event.data.message.role;
        sample.messageSource = event.data.message.source;
        // Settlement fields: the SEED validator rejects an assistant/message that
        // omits them ("has invalid settlement fields"), so their names and shapes
        // are part of the writable contract, not decoration.
        sample.streamShape = event.data.stream === undefined ? null : { keys: keysOf(event.data.stream), isArray: Array.isArray(event.data.stream) };
        sample.usageShape = event.data.usage === undefined ? null : { keys: keysOf(event.data.usage), value: event.data.usage };
        // Content-block shapes. Dropping these left a blind spot: a synthetic
        // fixture cannot announce a tool call the way the host does without
        // knowing what the announcing block looks like. Types and key names
        // only — block bodies are long, and the shape is what a fixture needs.
        const content = event.data.message.content;
        sample.contentShape = Array.isArray(content)
          ? content.slice(0, 6).map((block) => ({ type: block && block.type, keys: keysOf(block) }))
          : null;
      }
      entry.samples.push(sample);
    }
  }
  const shapeCatalogue = Object.fromEntries(
    Object.entries(catalogue).map(([type, e]) => [
      type,
      { count: e.count, rowKeys: [...e.rowKeys].sort(), dataKeys: [...e.dataKeys].sort(), samples: e.samples },
    ]),
  );

  // Surface vs log: which events the visible surface is built from.
  const surfaceTypes = {};
  for (const event of events) surfaceTypes[event.type] = (surfaceTypes[event.type] || 0) + 1;

  const report = {
    log: { path: logPath, bytes: raw.length, frames: frames.length, tornStart: tornStart ?? null, lines: lines.length, parseErrors: rows.filter((r) => r.__parseError).length },
    decode,
    header: headerRow ? { version: headerRow.version, id: headerRow.id, keys: keysOf(headerRow) } : null,
    eventCount: events.length,
    // The histogram was computed but never reported, which is how a filtered run
    // got mistaken for a full shape catalogue. It is the only cheap answer to
    // "does this log contain tool events at all?".
    typeCounts: surfaceTypes,
    shapeCatalogue,
  };
  const outFile = path.join(OUT_DIR, 'probe-log-shape.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  // Full catalogue goes to disk; stdout stays small enough that the tool-output
  // ladder cannot sample away the part that matters.
  console.log(
    JSON.stringify({
      report: 'scripts/out/probe-log-shape.json',
      log: report.log,
      decode: report.decode,
      types: Object.keys(shapeCatalogue).length,
      typeCounts: surfaceTypes,
    }, null, 1),
  );
})().catch((error) => {
  console.error(error && error.stack);
  process.exit(1);
});
