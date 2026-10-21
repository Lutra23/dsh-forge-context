// Shared reader for on-disk session logs.
//
// A session log is a zstd stream written as a sequence of INDEPENDENT frames,
// and a live session can leave one torn trailing frame. So the file cannot be
// handed to a single decompress call: every frame boundary has to be found by
// walking the frame headers, and a torn tail has to be reported rather than
// thrown -- a probe that dies on a live session measures nothing.
//
// Decoding goes through the OFFICIAL codec on purpose. `JSON.parse` of a row
// yields the persisted shape; `restoreReleasedV4Artifact` yields the SEMANTIC
// event the rest of the plugin will actually see. CC00 kept those two claims
// separate and this module preserves that split: `rows` is the raw truth,
// `events` is the decoded truth, and a decode failure is reported as data.
//
// Two probes depend on this file: probe-log-shape.cjs (CC00 evidence) and the
// CC03 corpus probe. One owner for the frame scanner, or a fix lands in one
// copy and rots in the other.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { seam } = require('./kernel.cjs');

const ZSTD_MAGIC = 4247762216;

/**
 * Locate every complete zstd frame in `buf`.
 *
 * Returns `{frames, tornStart}`; `tornStart` is the offset of an incomplete
 * trailing frame, which a live session legitimately leaves behind.
 */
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

/** The official codec pair, loaded once per process. */
let codecPromise = null;
function loadCodec() {
  codecPromise ||= (async () => {
    const mod = await seam('dsh-session-format-v3-to-v4');
    return {
      codec: mod.releasedV4SessionFormatCodec,
      restore: mod.restoreReleasedV4Artifact,
      known: (await seam('dsh-session')).KNOWN_SESSION_EVENT_TYPES,
    };
  })();
  return codecPromise;
}

/**
 * Read and decode one session log.
 *
 * Never throws for a bad log: parse errors and decode failures come back as
 * fields so a corpus scan can report "N of M decoded" instead of stopping at
 * the first damaged file.
 */
async function readSessionLog(logPath) {
  const { codec, restore, known } = await loadCodec();
  const out = { path: logPath, bytes: 0, frames: 0, tornStart: null, lines: 0, parseErrors: 0, header: null, rows: [], events: [], decode: { ok: false } };
  let raw;
  try {
    raw = fs.readFileSync(logPath);
  } catch (error) {
    out.decode = { ok: false, error: 'unreadable: ' + String(error && error.message) };
    return out;
  }
  out.bytes = raw.length;

  let text = '';
  try {
    const { frames, tornStart } = scanZstdFrames(raw);
    out.frames = frames.length;
    out.tornStart = tornStart ?? null;
    for (const f of frames) text += zlib.zstdDecompressSync(raw.subarray(f.start, f.end)).toString('utf8');
  } catch (error) {
    out.decode = { ok: false, error: 'frames: ' + String(error && error.message) };
    return out;
  }

  const lines = text.split('\n').filter(Boolean);
  out.lines = lines.length;
  const rows = lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      out.parseErrors++;
      return null;
    }
  });
  out.rows = rows;
  const [headerRow, ...eventRows] = rows;
  out.header = headerRow || null;

  try {
    const decoder = codec.createDecoder(headerRow);
    const collected = [];
    const context = { emitEvent: (e) => collected.push(e), emitRun: () => { throw new Error('unexpected stream run'); } };
    for (const row of eventRows) {
      if (row === null) continue;
      decoder.decodeRow(row, context);
    }
    const inherited = decoder.finish(context);
    const artifact = restore({ header: decoder.header, inheritedEventCount: inherited, events: collected }, known);
    out.events = artifact.events;
    // The official `Session` constructor refuses a SEEDED session without this
    // ("seeded session requires an inherited event count"), so a caller
    // rebuilding a Session from this log needs the number, not just the events.
    out.inheritedEventCount = inherited;
    out.isSeeded = Boolean(artifact.header && artifact.header.isSeeded);
    out.decode = { ok: true, headerId: artifact.header && artifact.header.id, version: artifact.header && artifact.header.version, inheritedEventCount: inherited };
  } catch (error) {
    out.decode = { ok: false, error: String(error && error.message) };
  }
  return out;
}

/**
 * Log generations inside one session directory, best first.
 *
 * Measured on this host: a session directory holds up to three names, and the
 * UNVERSIONED one is NOT the current log --
 *
 *   session.v4.jsonl.zstd   85 dirs   the current v4 log
 *   session.v3.jsonl.zstd    4 dirs   archived pre-v4 log
 *   session.jsonl.zstd      42 dirs   LEGACY content, v3 bytes under an
 *                                     unversioned name; the official decoder
 *                                     rejects it ("expected format v4 physical
 *                                     header")
 *
 * Picking the unversioned name looks like it works -- the files exist and they
 * decompress -- while every live session stays invisible. Highest version wins;
 * unversioned ranks below every numbered generation.
 */
function logCandidates(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const rank = (name) => {
    const m = /^session\.v(\d+)\.jsonl\.zstd$/.exec(name);
    if (m) return Number(m[1]);
    return name === 'session.jsonl.zstd' ? -1 : null;
  };
  return names
    .map((name) => ({ name, version: rank(name) }))
    .filter((e) => e.version !== null)
    .sort((a, b) => b.version - a.version)
    .map((e) => ({ name: e.name, version: e.version, path: path.join(dir, e.name) }));
}

/**
 * Every session directory under a sessions root, newest generation first.
 *
 * The layout is `<root>/<workspace-slug>/<session-id>/`; the slug is a lossy
 * encoding of a cwd, so it is never parsed -- only walked. A directory with no
 * log at all is skipped rather than reported as an empty session.
 */
function findSessionLogs(root, options = {}) {
  const found = [];
  let slugs;
  try {
    slugs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    const slugDir = path.join(root, slug.name);
    let sessions;
    try {
      sessions = fs.readdirSync(slugDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const dir = path.join(slugDir, session.name);
      const candidates = logCandidates(dir);
      if (!candidates.length) continue;
      found.push({
        sessionId: session.name,
        slug: slug.name,
        dir,
        logFile: candidates[0].name,
        path: candidates[0].path,
        // Every generation present, so a corpus report can show that the
        // selection was a choice and not an accident.
        variants: candidates.map((c) => c.name),
      });
    }
  }
  if (options.includeAllGenerations) {
    return found.flatMap((s) =>
      s.variants.map((name) => ({ ...s, logFile: name, path: path.join(s.dir, name) })),
    );
  }
  return found;
}

module.exports = { scanZstdFrames, readSessionLog, findSessionLogs, logCandidates, loadCodec };
