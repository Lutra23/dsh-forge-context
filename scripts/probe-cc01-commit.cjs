// CC01: run the REAL compaction transaction against a REAL Session, offline.
//
// This is the probe the whole CC01 design hangs on. Everything before it
// measured shapes and signatures; this one executes the four-step commit
// through the official engine, with an agent-authored summary injected via the
// one supported subclass hook.
//
// It answers, in one run, the questions CC01 left explicitly open:
//   Q1  can `compactRegion` (owner=current-turn, stability=whole-surface) run
//       mid-turn with a summary that returns without a network await?
//   Q2  does `ctx.sessions.flush()` really report durability participation —
//       i.e. does it return false when no persistence listener is installed?
//   Q3  can a cancellation before the first durable write leave the log at zero
//       new events (A05's "提交前取消零写")?
//
// Fixture shapes are not re-derived here: they are the winners CC00's shape
// matrix already proved against all five gates. Re-guessing them would only
// re-measure the guess.
//
//   node scripts/run-probe.mjs cc01-commit
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { seam, seamVersion } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const report = { generatedAt: new Date().toISOString(), host: {}, steps: [], cases: {} };

function record(step, fn) {
  try {
    const value = fn();
    report.steps.push({ step, ok: true, note: value === undefined ? undefined : String(value).slice(0, 300) });
    return { ok: true, value };
  } catch (err) {
    report.steps.push({ step, ok: false, error: String((err && err.message) || err).slice(0, 400) });
    return { ok: false, error: err };
  }
}

/** Let cordis effects (session enter/announce) settle. */
const settle = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  const cordis = await seam('cordis');
  const sessionMod = await seam('dsh-session');
  const projMod = await seam('dsh-session-projection');
  const meterMod = await seam('dsh-token-meter');
  const basicMod = await seam('dsh-compaction-basic');
  const compactionMod = await seam('dsh-compaction');
  const llm = await seam('dsh-llm');
  const codecMod = await seam('dsh-session-format-v3-to-v4');

  for (const p of ['dsh-session', 'dsh-session-projection', 'dsh-token-meter', 'dsh-compaction-basic', 'dsh-compaction', 'dsh-llm', 'dsh-session-format-v3-to-v4']) {
    report.host[p] = seamVersion(p);
  }

  const { Session, SessionStore, KNOWN_SESSION_EVENT_TYPES } = sessionMod;
  const { BasicCompactionEngine } = basicMod;
  const { releasedV4SessionFormatCodec: codec } = codecMod;

  // ── the subclass: one override, per the shipped extension contract ────────
  // `inject` drops "llm" because an agent-authored summary never calls the
  // model. That is what makes this fixture runnable without a provider.
  class ForgeCompactionEngine extends BasicCompactionEngine {
    static inject = ['tokenMeter', 'sessions'];
    async summarize(input, agent, signal) {
      signal?.throwIfAborted();
      const authored = agent.forgeAuthoredSummary;
      if (authored === undefined) throw new Error('forge: no agent-authored summary pending for this session');
      return {
        summary: authored.summary,
        provider: authored.provider,
        model: authored.model,
        maxTokens: authored.maxTokens,
        usage: authored.usage,
        // The ONLY durable carrier for plugin ledger fields (CC00 §7).
        rawOutput: authored.rawOutput,
      };
    }
  }

  const ctx = new cordis.Context();
  await ctx.plugin(SessionStore);
  await ctx.plugin(projMod.SessionProjectionRegistry);
  await ctx.plugin(meterMod.TokenMeter);
  await ctx.plugin(ForgeCompactionEngine);
  await settle();

  report.host.services = ['sessions', 'sessionProjections', 'tokenMeter', 'compaction']
    .map((n) => `${n}=${ctx.get(n) === undefined ? 'MISSING' : 'ok'}`)
    .join(' ');

  // ── fixture: CC00's shape-matrix winners, turn left OPEN ─────────────────
  const wrapWith = (type, msg) => {
    if (type === 'system/message') return { turn: 1, step: 1, message: msg };
    if (type === 'user/message') return msg;
    if (type === 'assistant/message') {
      return {
        turn: 1, step: 1,
        message: { ...msg, source: { kind: 'model', provider: 'probe', model: 'probe' } },
        stream: [],
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0 },
      };
    }
    throw new Error(`no durable shape for ${type}`);
  };

  /** Build one live session with the given id and seed it with real content. */
  async function makeSession(id, { withFlushListener }) {
    let flushes = 0;
    if (withFlushListener) ctx.on('session/flush', () => { flushes += 1; });

    const session = ctx.sessions.create(id, { meta: { cwd: process.cwd(), agentPreset: 'forge' } });
    await settle();
    record(`${id}: turn/start`, () => session.append('turn/start', { turn: 1 }));
    record(`${id}: step/start`, () => session.append('step/start', { turn: 1, step: 1 }));
    record(`${id}: system/message`, () =>
      session.append('system/message', wrapWith('system/message', llm.createSystemMessage('SYSTEM cc01 probe')), { surfaceOp: 'append' }));
    // Route-priced, not heuristic-priced: the kernel's NO_GAIN guard compares the
    // framed summary against `shadowedRouteTokenCount` (sum of node.tokens). A
    // fixture of short one-liners can never beat its own summary, so the bodies
    // are padded to a realistic size while keeping the assertion prefixes intact.
    const filler = (prefix, n) => `${prefix} ${'the pipeline stage caches its intermediate artifacts '.repeat(n)}`;
    record(`${id}: user/message U1`, () =>
      session.append('user/message', wrapWith('user/message', llm.createUserMessage({ content: [{ type: 'text', text: filler('U1 a long first question about the build pipeline', 30) }], source: { kind: 'user' } })), { surfaceOp: 'append' }));
    record(`${id}: assistant/message A1`, () =>
      session.append('assistant/message', wrapWith('assistant/message', llm.createAssistantMessage({ content: [{ type: 'text', text: filler('A1 a long answer describing the stages', 30) }] })), { surfaceOp: 'append' }));
    record(`${id}: user/message U2`, () =>
      session.append('user/message', wrapWith('user/message', llm.createUserMessage({ content: [{ type: 'text', text: 'U2 a follow-up question that should remain visible after compaction' }], source: { kind: 'user' } })), { surfaceOp: 'append' }));
    return { session, flushes: () => flushes };
  }

  // ── case A: happy path ───────────────────────────────────────────────────
  {
    const { session, flushes } = await makeSession('cc01-a01-happy', { withFlushListener: true });
    const surface = [...session.surface.nodes];
    report.cases.happy = { surfaceNodes: surface, surfaceGeneration: session.surface.replaceGeneration };

    const meter = ctx.get('tokenMeter');
    const measured = record('happy: tokenMeter.measure', () => {
      const m = meter.measure(session);
      return JSON.stringify({ nodes: m.nodes.map((n) => ({ seq: n.seq, tokens: n.tokens, heuristicTokens: n.heuristicTokens })), totalTokens: m.totalTokens });
    });
    if (measured.ok) report.cases.happy.measurement = measured.value;

    // The surface head holds the system prompt: "node 0 holds the system prompt
    // and may be rewritten only by a system/message over exactly that node". A
    // compaction replace over it is refused — and by then `compaction/summary` is
    // already durable, producing an orphan summary, which A02 forbids. The
    // engine's own `selectCompactableRange` starts at index 1 whenever a system
    // head exists; CC01's admission layer must do the same. Measured, not
    // assumed: an earlier run of this probe died on exactly this rule.
    const headSeq = session.surface.nodes[0];
    const headEvent = session.eventAt(headSeq);
    const firstIdx = headEvent !== undefined && headEvent.type === 'system/message' ? 1 : 0;
    const start = surface[firstIdx];
    const end = surface[surface.length - 2];
    report.cases.happy.head = { headSeq, headType: headEvent === undefined ? null : headEvent.type, firstIdx };
    report.cases.happy.span = { start, end };

    const seqBefore = session.seq;
    const agent = {
      session,
      forgeAuthoredSummary: {
        summary: [{ type: 'text', text: 'CC01 summary: the build pipeline was discussed; the bottleneck is in the caching layer.' }],
        provider: 'probe',
        model: 'probe',
        maxTokens: 1024,
        usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11, cacheReadTokens: 0 },
        rawOutput: JSON.stringify({ operationId: 'op-cc01-0001', requestHash: 'rh-cc01-0001' }),
      },
    };

    let compactResult = null;
    let compactError = null;
    try {
      compactResult = await ctx.get('compaction').compactRegion(start, end, agent, new AbortController().signal);
    } catch (err) {
      compactError = err;
    }
    report.cases.happy.error = compactError === null ? null : { name: compactError.name, message: String(compactError.message).slice(0, 300) };
    report.cases.happy.result = compactResult === null ? null : {
      shadowedRange: compactResult.shadowedRange,
      shadowedSeqs: compactResult.shadowedSeqs,
      shadowedTokenCount: compactResult.shadowedTokenCount,
      endSeq: compactResult.endSeq,
    };

    // What actually landed, in order.
    report.cases.happy.eventsWritten = session.snapshotEvents()
      .filter((e) => e.seq >= seqBefore)
      .map((e) => ({ seq: e.seq, type: e.type, surfaceOp: e.surfaceOp === undefined ? null : e.surfaceOp, dataKeys: e.data && typeof e.data === 'object' ? Object.keys(e.data) : null }));

    // Durability barrier: compactRegion passes NO flush, so CC01 must add its own.
    const flushResult = record('happy: sessions.flush', () => ctx.get('sessions').flush(session));
    const flushValue = flushResult.ok ? await flushResult.value : undefined;
    report.cases.happy.flush = { returned: flushValue, listenerCalls: flushes() };

    // CC00 §3: never hand-roll a `source.plugin === 'compact'` predicate. Ask the
    // official one whether the replacement message really carries checkpoint
    // identity, rather than trusting that it does.
    record('happy: checkpoint source', () => {
      const events = session.snapshotEvents();
      const replacement = events.find((e) => e.surfaceOp !== undefined && e.surfaceOp.op === 'replace');
      if (replacement === undefined) throw new Error('no replacement event found');
      const startEvent = events.filter((e) => e.type === 'compaction/start').pop();
      if (startEvent === undefined) throw new Error('no compaction/start found');
      const source = replacement.data && replacement.data.source;
      const startId = startEvent.data && startEvent.data.compactionId;
      return JSON.stringify({
        eventSeq: replacement.seq,
        isCheckpoint: compactionMod.isCompactCheckpointSource(source),
        kind: source && source.kind,
        // Real pairing check: the replacement's identity must be the very id the
        // transaction opened with. Comparing the value to itself would be a
        // tautology dressed as evidence.
        compactionIdMatchesStart: source !== undefined && source.compactionId !== undefined && String(source.compactionId) === String(startId),
        startId: String(startId).slice(0, 8),
        sourceId: String(source && source.compactionId).slice(0, 8),
      });
    });
    record('happy: deriveMessages', () => session.deriveMessages().map((m) => m.role).join(','));
    record('happy: codec round trip', () => {
      const header = { ...session.header, delegationDepth: 0 };
      const events = session.snapshotEvents();
      for (const e of events) codec.encodeEvent(e);
      codecMod.assertReleasedV4Relationships({ header, inheritedEventCount: 0, events: [...events, ...[]] }, KNOWN_SESSION_EVENT_TYPES);
      return `${events.length} events encoded + relationships accepted`;
    });
    // Restart: reseed from the log alone and confirm the checkpoint hides the originals.
    record('happy: restart seed', () => {
      const reborn = new Session(session.id, session.snapshotEvents(), session.header);
      const messages = reborn.deriveMessages();
      const texts = JSON.stringify(messages);
      return JSON.stringify({
        messages: messages.length,
        summaryVisible: texts.includes('CC01 summary'),
        originalsHidden: !texts.includes('U1 a long first question'),
        tailVisible: texts.includes('U2 a follow-up'),
      });
    });
  }

  // ── case B: durability participation is real, not assumed ────────────────
  // `ctx.on` is CONTEXT-scoped, not session-scoped. The listener installed for
  // case A still fires for every later session in the same context, so the first
  // run of this probe reported `true` here purely from that leak. The false
  // branch needs a context carrying no manual listener at all.
  {
    const ctx2 = new cordis.Context();
    await ctx2.plugin(SessionStore);
    await ctx2.plugin(projMod.SessionProjectionRegistry);
    await ctx2.plugin(meterMod.TokenMeter);
    await settle();
    const bare = ctx2.sessions.create('cc01-a01-noflush', { meta: { cwd: process.cwd() } });
    await settle();
    const outcome = await ctx2.get('sessions').flush(bare).then(
      (v) => ({ ok: true, value: v }),
      (e) => ({ ok: false, error: String(e.message) }),
    );
    // No manual listener here, so `true` would mean a built-in plugin
    // (projection registry / token meter) participates in durability.
    report.cases.flushWithoutListener = { ...outcome, manualListeners: 0 };
  }

  // ── case C: where does "cancel before commit = zero writes" actually live? ─
  // Measured, not assumed. `compactSurfaceRegion` opens with
  //     if (options.owner === null) signal?.throwIfAborted();
  // so the current-turn path (the ONLY one a tool call can take) never
  // pre-checks the signal — it is merely forwarded into `summarize()`. The
  // transaction therefore always lands `compaction/start` first.
  // C1 records that kernel behaviour; C2 shows the only way to reach zero writes.
  {
    // C1 — call anyway with an already-aborted signal.
    const { session } = await makeSession('cc01-a05-cancel-kernel', { withFlushListener: true });
    const surface = [...session.surface.nodes];
    const seqBefore = session.seq;
    const controller = new AbortController();
    controller.abort(new Error('cc01: cancelled before commit'));
    let error = null;
    try {
      await ctx.get('compaction').compactRegion(
        surface[0], surface[surface.length - 2],
        { session, forgeAuthoredSummary: { summary: [{ type: 'text', text: 'never written' }], provider: 'p', model: 'm', maxTokens: 1, usage: {} } },
        controller.signal,
      );
    } catch (err) {
      error = err;
    }
    const written = session.snapshotEvents().filter((e) => e.seq >= seqBefore);
    report.cases.cancelKernelPath = {
      error: error === null ? null : String(error.message).slice(0, 200),
      seqBefore,
      seqAfter: session.seq,
      newEvents: written.map((e) => e.type),
      // A matched start/end pair with an `error` field is a CONSISTENT log — the
      // attempt is recorded, not left dangling. Non-zero writes, but not damage.
      pairClosed: written.some((e) => e.type === 'compaction/end' && e.data && e.data.error !== undefined),
      replacementWritten: written.some((e) => e.surfaceOp !== undefined && e.surfaceOp.op === 'replace'),
    };
  }
  {
    // C2 — the admission layer's pre-flight check: abort BEFORE touching the log.
    const { session } = await makeSession('cc01-a05-cancel-preflight', { withFlushListener: true });
    const seqBefore = session.seq;
    const controller = new AbortController();
    controller.abort(new Error('cc01: cancelled in admission'));
    let error = null;
    try {
      controller.signal.throwIfAborted();          // ← CC01's own pre-flight gate
      await ctx.get('compaction').compactRegion(session.surface.nodes[0], session.surface.nodes[0], { session }, controller.signal);
    } catch (err) {
      error = err;
    }
    report.cases.cancelPreflight = {
      error: error === null ? null : String(error.message).slice(0, 120),
      seqBefore,
      seqAfter: session.seq,
      newEvents: session.snapshotEvents().filter((e) => e.seq >= seqBefore).map((e) => e.type),
    };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc01-commit.json'), JSON.stringify(report, null, 2));

  // ── compact console summary; the report is on disk ───────────────────────
  const c = report.cases;
  console.log('── CC01 real-transaction probe ──');
  console.log('services :', report.host.services);
  const fails = report.steps.filter((s) => !s.ok);
  console.log(`steps    : ${report.steps.length - fails.length}/${report.steps.length} ok`);
  for (const f of fails.slice(0, 6)) console.log(`   FAIL ${f.step}: ${f.error}`);
  console.log('happy    : span', JSON.stringify(c.happy && c.happy.span), '→', c.happy && c.happy.error ? `ERROR ${c.happy.error.name}: ${c.happy.error.message}` : 'committed');
  if (c.happy && c.happy.result) console.log('           result', JSON.stringify(c.happy.result));
  if (c.happy) console.log('           events', JSON.stringify((c.happy.eventsWritten || []).map((e) => `${e.seq}:${e.type}`)));
  if (c.happy) console.log('           flush ', JSON.stringify(c.happy.flush));
  console.log('no-flush :', JSON.stringify(c.flushWithoutListener));
  console.log('cancel/kernel  :', JSON.stringify(c.cancelKernelPath));
  console.log('cancel/preflight:', JSON.stringify(c.cancelPreflight));
  console.log('report → scripts/out/probe-cc01-commit.json');
})().catch((err) => {
  console.error('probe failed:', err);
  process.exit(1);
});
