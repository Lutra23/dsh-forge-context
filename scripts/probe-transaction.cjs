// CC00 probe 2/4 — the durable commit path, measured on the installed kernel.
//
//   ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" --expose-internals probe-transaction.cjs
//
// Question: can ONE compaction be written, flushed, re-read from the physical
// log, and restored by the OFFICIAL reader — and what happens to every truncated
// prefix of that log if the write dies mid-way?
//
// Path under test (modelled on dsh-compaction-basic, which is package-internal
// and not exported by the seam):
//   1 compaction/start  { compactionId, turn }
//   2 compaction/summary{ compactionId, summary, shadowedRange, shadowedSeqs,
//                         shadowedTokenCount, provider, model, rawOutput? }
//   3 user/message      createUserMessage({ content: summary,
//                         source: compactCheckpointSource(compactionId) })
//                       + surfaceOp { op:'replace', startSeq, endSeq }
//                       + sourceEventSeqs: [ ...shadowed ]
//   4 compaction/end    { compactionId, turn }
//
// FIVE independent gates stand between a payload and a durable event, and three
// rounds of this probe were each invalidated by a DIFFERENT one of them:
//   * append accepted a bare assistant/message; encodeEvent accepted it too; only
//     deriveMessages exploded.
//   * the relationship gate rejected a {message}-wrapped write with no turn/step.
//   * the Session SEED validator rejected the turn/step-wrapped write because the
//     top level carried no model source ("message must have model source").
// A payload only counts as writable if it survives ALL FIVE. The matrix below
// measures every (type x variant) cell against all five, and the fixture then
// builds itself from the variants that actually won — a probe that hard-codes a
// guessed shape is a probe that measures its own bug.
//
// Report lands in scripts/out/*.json AND a compact summary on stdout: stdout is
// subject to the host's output-ladder sampling, a file is not, and a truncated
// evidence artifact is not evidence.
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { seam, seamVersion, ASAR_DSH } = require('./lib/kernel.cjs');

const OUT_DIR = path.join(__dirname, 'out');
fs.mkdirSync(OUT_DIR, { recursive: true });

const report = { host: { asarDsh: ASAR_DSH, packages: {} }, gates: {}, shapeMatrix: {}, shapeVerdict: {}, chosenShapes: {}, fixture: null, transaction: null, format: null, recovery: null, recoverySteps: [], failedPrefixes: null, steps: [] };

function record(name, fn, sink) {
  try {
    const value = fn();
    (sink || report.steps).push({ name, ok: true });
    return { ok: true, value };
  } catch (error) {
    (sink || report.steps).push({ name, ok: false, error: String(error && error.message) });
    return { ok: false, error };
  }
}
const clip = (value, n) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text === undefined ? null : text.length > n ? text.slice(0, n) + '…' : text;
};
function signature(fn) {
  if (typeof fn !== 'function') return null;
  return { arity: fn.length, source: String(fn).slice(0, 200) };
}

(async () => {
  const sessionMod = await seam('dsh-session');
  const compactionMod = await seam('dsh-compaction');
  const llm = await seam('dsh-llm');
  const codecMod = await seam('dsh-session-format-v3-to-v4');

  for (const p of ['dsh-session', 'dsh-compaction', 'dsh-llm', 'dsh-session-format-v3-to-v4']) {
    report.host.packages[p] = seamVersion(p);
  }

  const { Session, KNOWN_SESSION_EVENT_TYPES, isSurfaceEvent } = sessionMod;
  const { releasedV4SessionFormatCodec: codec, restoreReleasedV4Artifact } = codecMod;

  report.gates = {
    assertV4RowAdmission: signature(codecMod.assertV4RowAdmission),
    assertReleasedV4Header: signature(codecMod.assertReleasedV4Header),
    assertReleasedV4Relationships: signature(codecMod.assertReleasedV4Relationships),
    restoreReleasedV4Artifact: signature(restoreReleasedV4Artifact),
    encodeHeader: signature(codec.encodeHeader),
    encodeEvent: signature(codec.encodeEvent),
    createDecoder: signature(codec.createDecoder),
    compactCheckpointSource: signature(compactionMod.compactCheckpointSource),
    CompactionId: signature(compactionMod.CompactionId),
  };

  // ---- shape matrix: 4 types x 4 variants x 5 gates ----------------------
  const builders = {
    'system/message': () => llm.createSystemMessage('shape check'),
    'user/message': () => llm.createUserMessage({ content: [{ type: 'text', text: 'shape check' }], source: { kind: 'user' } }),
    'assistant/message': () => llm.createAssistantMessage({ content: [{ type: 'text', text: 'shape check' }] }),
    'developer/message': () => llm.createDeveloperMessage({ content: [{ type: 'text', text: 'shape check' }] }),
  };
  const variants = {
    bare: (msg) => msg,
    wrapped: (msg) => ({ message: msg }),
    'coords+wrapped': (msg) => ({ turn: 1, step: 1, message: msg }),
    'coords+merged': (msg) => ({ ...msg, turn: 1, step: 1 }),
    // The REAL log shape, measured by probe-log-shape.cjs on a host-written log
    // (seq 19): data carries {turn, step, message, stream, usage} and
    // message.source is a FULL model source (kind+provider+model). The seed
    // validator wants that route; a bare createAssistantMessage({content})
    // supplies only {kind:'model'} and is refused.
    'coords+wrapped+route': (msg) => ({ turn: 1, step: 1, message: { ...msg, source: { kind: 'model', provider: 'probe', model: 'probe' } } }),
    // Settlement fields, measured on the same real log: data.stream is an ARRAY
    // and data.usage is {inputTokens, outputTokens, totalTokens, cacheReadTokens}.
    // The seed validator names them ("has invalid settlement fields").
    'coords+wrapped+settled': (msg) => ({
      turn: 1,
      step: 1,
      message: { ...msg, source: { kind: 'model', provider: 'probe', model: 'probe' } },
      stream: [],
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
    }),
  };
  for (const [type, build] of Object.entries(builders)) {
    report.shapeMatrix[type] = {};
    for (const [variant, wrap] of Object.entries(variants)) {
      const probe = new Session(`cc00-shape-${type.replace('/', '-')}-${variant.replace('+', '-')}`);
      probe.append('turn/start', { turn: 1 });
      probe.append('step/start', { turn: 1, step: 1 });
      const appended = record('shape:append', () => probe.append(type, wrap(build()), { surfaceOp: 'append' }));
      const bail = { ok: false, error: new Error('append failed') };
      const encoded = appended.ok ? record('shape:encode', () => codec.encodeEvent(probe.eventAt(2))) : bail;
      const derived = appended.ok ? record('shape:derive', () => probe.deriveMessages().map((m) => m.role)) : bail;
      const related = appended.ok
        ? record('shape:relationships', () => codecMod.assertReleasedV4Relationships({ header: { ...probe.header, delegationDepth: 0 }, inheritedEventCount: 0, events: probe.snapshotEvents() }, KNOWN_SESSION_EVENT_TYPES))
        : bail;
      // Gate 5: the SEED validator, i.e. what a restart actually runs. The seed
      // id MUST equal the header id or every cell fails on identity alone.
      const seeded = appended.ok ? record('shape:seed', () => new Session(probe.id, probe.snapshotEvents(), probe.header).deriveMessages().map((m) => m.role)) : bail;
      const gates = { append: appended.ok, encode: encoded.ok, derive: derived.ok, relationships: related.ok, seed: seeded.ok };
      report.shapeMatrix[type][variant] = {
        ...gates,
        pass: Object.values(gates).every(Boolean),
        firstError: [appended, encoded, derived, related, seeded].filter((r) => !r.ok).map((r) => String((r.error && r.error.message) || r.error))[0] || null,
        durableData: appended.ok ? clip(probe.eventAt(2) && probe.eventAt(2).data, 200) : null,
      };
    }
  }
  report.shapeVerdict = Object.fromEntries(
    Object.entries(report.shapeMatrix).map(([type, rows]) => [type, Object.entries(rows).filter(([, r]) => r.pass).map(([v]) => v)]),
  );
  // The fixture writes only what won; no shape in this file is a guess.
  const pick = (type) => (report.shapeVerdict[type] || [])[0];
  report.chosenShapes = { systemMessage: pick('system/message'), assistantMessage: pick('assistant/message') };
  const wrapWith = (type, msg) => {
    const variant = pick(type);
    if (variant === undefined) throw new Error(`no durable shape found for ${type}`);
    return variants[variant](msg);
  };

  // ---- source kind admission --------------------------------------------
  // Which `source.kind` values 0.2.0-rc.2 admits on a durable row. The plugin's
  // own writes need a namespace of their own, and an unadmitted kind must fail
  // LOUDLY here rather than silently at the next restart.
  report.sourceKinds = {};
  for (const kind of ['user', 'compact-checkpoint', 'runtime-context', 'plugin:dsh-forge-context', 'plugin:acp-nudge', 'forge-context', 'memo-recall', 'model', 'system-prompt']) {
    const probe = new Session(`cc00-kind-${kind.replace(/[^a-z0-9]+/gi, '-')}`);
    probe.append('turn/start', { turn: 1 });
    probe.append('step/start', { turn: 1, step: 1 });
    const appended = record('kind:append', () => probe.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'kind check' }], source: { kind } }), { surfaceOp: 'append' }));
    const bail = { ok: false, error: new Error('append failed') };
    const encoded = appended.ok ? record('kind:encode', () => codec.encodeEvent(probe.eventAt(2))) : bail;
    const seeded = appended.ok ? record('kind:seed', () => new Session(probe.id, probe.snapshotEvents(), probe.header).deriveMessages().length) : bail;
    report.sourceKinds[kind] = {
      append: appended.ok,
      encode: encoded.ok,
      seed: seeded.ok,
      firstError: [appended, encoded, seeded].filter((r) => !r.ok).map((r) => String((r.error && r.error.message) || r.error))[0] || null,
    };
  }

  // ---- fixture (shapes taken from the matrix, turn left OPEN) ------------
  const session = new Session('cc00-transaction-fixture');
  record('fixture:turn/start', () => session.append('turn/start', { turn: 1 }));
  record('fixture:step/start', () => session.append('step/start', { turn: 1, step: 1 }));
  record('fixture:system/message', () =>
    session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc00')), { surfaceOp: 'append' }));
  record('fixture:user/message U1', () =>
    session.append('user/message', wrapWith('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'U1 first question about the build' }], source: { kind: 'user' } })), { surfaceOp: 'append' }));
  record('fixture:assistant/message A1', () =>
    session.append('assistant/message', wrapWith('assistant/message', llm.createAssistantMessage({ content: [{ type: 'text', text: 'A1 answered the first question' }] })), { surfaceOp: 'append' }));

  // compaction/* must name the OPEN turn — see the module header. The turn is
  // closed only after the transaction, exactly as the host compacts mid-turn.
  const surfaceSeqs = session
    .snapshotEvents()
    .filter((e) => ['user/message', 'assistant/message', 'tool/result'].includes(e.type))
    .map((e) => e.seq);
  report.fixture = { openTurnAtTransaction: 1, surfaceSeqs };

  // ---- the transaction ---------------------------------------------------
  const start = surfaceSeqs[0];
  const end = surfaceSeqs[surfaceSeqs.length - 1];
  report.transaction = { requestedSpan: { start, end }, writes: [] };
  {
    const compactionId = compactionMod.CompactionId(randomUUID());
    const summary = [{ type: 'text', text: 'CC00 summary of the shadowed span' }];
    const w = (name, fn) => {
      try {
        const event = fn();
        report.transaction.writes.push({ name, ok: true, seq: event && event.seq, type: event && event.type });
        return event;
      } catch (error) {
        report.transaction.writes.push({ name, ok: false, error: String(error && error.message) });
        return null;
      }
    };
    w('compaction/start', () => session.append('compaction/start', { compactionId, turn: 1 }));
    w('compaction/summary', () =>
      session.append('compaction/summary', {
        compactionId,
        summary,
        shadowedRange: { start, end },
        shadowedSeqs: surfaceSeqs.slice(),
        shadowedTokenCount: 42,
        provider: 'probe',
        model: 'probe',
      }));
    w('user/message checkpoint replace', () =>
      session.append('user/message', llm.createUserMessage({ content: summary, source: compactionMod.compactCheckpointSource(compactionId) }), {
        surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
        sourceEventSeqs: surfaceSeqs.slice(),
      }));
    w('compaction/end', () => session.append('compaction/end', { compactionId, turn: 1 }));
    report.transaction.compactionId = String(compactionId);
    report.transaction.liveSurface = record('live:deriveMessages', () =>
      session.deriveMessages().map((m) => ({ role: m.role, kind: m.source && m.source.kind, text: clip(m.content, 90) })),
    ).value || null;
  }

  // Close the turn only now.
  record('fixture:step/end', () => session.append('step/end', { turn: 1, step: 1, reason: { kind: 'completed' } }));
  record('fixture:turn/end', () => session.append('turn/end', { turn: 1, reason: { kind: 'completed' } }));
  const layout = session.snapshotEvents().map((e) => ({ seq: e.seq, type: e.type, surfaceEligible: Boolean(isSurfaceEvent(e)) }));
  report.fixture.eventCount = layout.length;
  report.fixture.layout = layout;

  // ---- format gate -------------------------------------------------------
  report.format = { rows: [], rejected: [] };
  try {
    const header = { ...session.header, delegationDepth: 0 };
    const headerRow = codec.encodeHeader(header, 0);
    const events = session.snapshotEvents();
    const rows = [];
    for (const event of events) {
      try {
        const row = codec.encodeEvent(event);
        rows.push(row);
        report.format.rows.push({ seq: event.seq, type: event.type, ok: true, row: clip(row, 360) });
      } catch (error) {
        report.format.rows.push({ seq: event.seq, type: event.type, ok: false, error: String(error && error.message) });
        report.format.rejected.push(event.type);
      }
    }
    report.format.headerRowOk = true;
    report.format.rowCount = rows.length;

    const relationships = record('format:assertReleasedV4Relationships', () => codecMod.assertReleasedV4Relationships({ header, inheritedEventCount: 0, events }, KNOWN_SESSION_EVENT_TYPES), report.recoverySteps);
    report.format.relationships = relationships.ok ? 'accepted' : `rejected: ${String(relationships.error && relationships.error.message)}`;

    // ---- recovery: physical JSONL round trip through the official reader --
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc00-format-'));
    try {
      const file = path.join(dir, 'session.v4.jsonl');
      fs.writeFileSync(file, [headerRow, ...rows].map((r) => JSON.stringify(r)).join('\n') + '\n');
      const parsed = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
      const [h, ...saved] = parsed;
      const decodeAll = (subset) => {
        const decoder = codec.createDecoder(h);
        const collected = [];
        const context = { emitEvent: (e) => collected.push(e), emitRun: () => { throw new Error('unexpected stream run'); } };
        for (let i = 0; i < subset.length; i++) {
          try {
            decoder.decodeRow(subset[i], context);
          } catch (error) {
            throw new Error(`decodeRow[${i}] type=${subset[i] && subset[i].type}: ${error && error.message}`);
          }
        }
        const inherited = decoder.finish(context);
        return restoreReleasedV4Artifact({ header: decoder.header, inheritedEventCount: inherited, events: collected }, KNOWN_SESSION_EVENT_TYPES);
      };
      const restored = record('recovery:decodeAll', () => decodeAll(saved), report.recoverySteps);
      const reopened = restored.ok ? record('recovery:new Session', () => new Session(session.id, restored.value.events, restored.value.header), report.recoverySteps) : null;
      const before = record('recovery:deriveMessages(live)', () => session.deriveMessages(), report.recoverySteps);
      const after = reopened && reopened.ok ? record('recovery:deriveMessages(reopened)', () => reopened.value.deriveMessages(), report.recoverySteps) : null;
      report.recovery = {
        fileBytes: fs.statSync(file).size,
        restoredEventCount: restored.ok ? restored.value.events.length : null,
        messagesEqual: Boolean(before && before.ok && after && after.ok) && JSON.stringify(before.value) === JSON.stringify(after.value),
        summaryVisible: Boolean(after && after.ok) && after.value.some((m) => JSON.stringify(m.content).includes('CC00 summary')),
        originalsHidden: Boolean(after && after.ok) && !after.value.some((m) => JSON.stringify(m.content).includes('U1 first question')),
        roles: after && after.ok ? after.value.map((m) => m.role) : null,
      };

      // ---- failed prefixes: every truncation point of the same log --------
      const prefixRows = [];
      for (let k = 0; k <= saved.length; k++) {
        const subset = saved.slice(0, k);
        const lastType = k === 0 ? '(header only)' : (subset[k - 1].type || '?');
        try {
          const artifact = decodeAll(subset);
          // A prefix is only "recoverable" if a restarted session can also re-seed
          // from it — decode-then-throw is the failure mode this measures.
          new Session(session.id, artifact.events, artifact.header).deriveMessages();
          prefixRows.push({ keep: k, lastType, ok: true, events: artifact.events.length });
        } catch (error) {
          prefixRows.push({ keep: k, lastType, ok: false, error: String(error && error.message).slice(0, 160) });
        }
      }
      report.failedPrefixes = { total: prefixRows.length, accepted: prefixRows.filter((r) => r.ok).length, rejected: prefixRows.filter((r) => !r.ok).length, rows: prefixRows };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch (error) {
    report.format.fatal = String(error && error.message);
  }

  const outFile = path.join(OUT_DIR, 'probe-transaction.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2));
  const summary = {
    report: 'scripts/out/probe-transaction.json',
    chosenShapes: report.chosenShapes,
    transactionWrites: report.transaction.writes.map((w) => `${w.name}=${w.ok ? 'ok' : 'FAIL'}`).join(' '),
    rowsAccepted: `${report.format.rows.filter((r) => r.ok).length}/${report.format.rows.length}`,
    relationships: report.format.relationships,
    recovery: report.recovery,
    prefixFirstFailure: (report.failedPrefixes && report.failedPrefixes.rows.find((r) => !r.ok)) || null,
    prefixes: report.failedPrefixes && report.failedPrefixes.rows.map((r) => `${r.keep}:${r.ok ? 'ok' : 'NO'}`).join(' '),
    shapeVerdict: report.shapeVerdict,
    sourceKinds: report.sourceKinds,
    shapeErrors: Object.fromEntries(
      Object.entries(report.shapeMatrix).map(([type, rows]) => [type, Object.fromEntries(Object.entries(rows).map(([v, r]) => [v, r.firstError]))]),
    ),
  };
  fs.writeFileSync(path.join(OUT_DIR, 'probe-transaction.summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 1));
})().catch((error) => {
  console.error(error && error.stack);
  process.exit(1);
});
