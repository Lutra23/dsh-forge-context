// User-message probe: enumeration, and the summary path built on it.
//
// Why this exists (measured 2026-10-11): one summary used to cost a paging
// expedition first — `candidates` listed seqs with no text, `blocks` reports
// `kind` but neither text nor producer (plugin snapshots are user-ROLE too), and
// `search` only finds words the caller already remembers. The acceptance for the
// fix is therefore about ENUMERATION, and this probe measures it on the real
// host against the SHIPPED dist bundle:
//
//   U1  the criterion is `source.kind === 'user'` and nothing else; the listing
//       is complete, ordered, pageable, and can drop text without losing entries;
//   U2  a candidate carries its span's real user messages, and the seqs it names
//       as substantive are the same set the write-time gate demands;
//   U3  a summary written from those embedded words commits, and afterwards the
//       user's original is still enumerated, still readable by seq, and no longer
//       proposed for compression.
//
//   node scripts/run-probe.mjs user-messages
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { seam, seamDir } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
const report = { generatedAt: new Date().toISOString(), steps: [], cases: {} };

function ensureShim(pkg) {
  const dir = path.join(PKG_ROOT, 'node_modules', '@deepseek-ai', pkg);
  const url = pathToFileURL(seamDir(pkg) + '/lib/index.js').href;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `@deepseek-ai/${pkg}`, version: '0.0.0-probe-shim', type: 'module', main: 'index.js',
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`);
}

const settle = () => new Promise((r) => setTimeout(r, 0));

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);

  const cordis = await seam('cordis');
  const sessionMod = await seam('dsh-session');
  const projMod = await seam('dsh-session-projection');
  const meterMod = await seam('dsh-token-meter');
  const llm = await seam('dsh-llm');

  const ctx = new cordis.Context();
  await ctx.plugin(sessionMod.SessionStore);
  await ctx.plugin(projMod.SessionProjectionRegistry);
  await ctx.plugin(meterMod.TokenMeter);
  await ctx.plugin(mod.default); // the shipped engine, as the single owner
  await settle();
  ctx.on('session/flush', () => { /* durability participation */ });
  const deps = {engine: ctx.compaction, sessions: ctx.sessions};
  report.steps.push({step: 'services', ok: true, note: ['sessions', 'sessionProjections', 'tokenMeter', 'compaction']
    .map((n) => `${n}=${ctx.get(n) === undefined ? 'MISSING' : 'ok'}`).join(' ')});

  let n = 0;
  const mk = () => {
    const s = ctx.sessions.create('um-probe-' + (++n), {meta: {cwd: __dirname, agentPreset: 'forge'}});
    s.append('turn/start', {turn: 1});
    s.append('step/start', {turn: 1, step: 1});
    s.append('system/message', {turn: 1, step: 1, message: llm.createSystemMessage('Offline user-message probe')}, {surfaceOp: 'append'});
    return s;
  };
  const user = (s, text, kind = 'user') =>
    s.append('user/message', llm.createUserMessage({content: [{type: 'text', text}], source: {kind}}), {surfaceOp: 'append'}).seq;
  const filler = (s, tag) => s.append('assistant/message', {
    turn: 1, step: 1,
    message: {...llm.createAssistantMessage({content: [{type: 'text', text: `Evidence ${tag} ${'historical text '.repeat(200)}`}]}),
      source: {kind: 'model', provider: 'test', model: 'offline'}},
    stream: [], usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0},
  }, {surfaceOp: 'append'}).seq;

  // ── U1: enumeration ───────────────────────────────────────────────────────
  {
    const s = mk();
    const real = user(s, '先给一条真要求：所有结论都要有现场证据。');
    const memo = user(s, '此处的旧记忆快照已失效。', 'memo-recall-retired');
    const retired = user(s, '上下文整理已确认；operationId：x。', 'forge-context-retired');
    const checkpoint = user(s, '历史资料转述', 'compact-checkpoint');
    const nudge = user(s, '继续');
    const longText = '长要求：' + '压缩后我仍要能找回这句原话。'.repeat(200);
    const long = user(s, longText);

    const list = mod.readUserMessages(s);
    const indexOnly = mod.readUserMessages(s, {withText: false});
    const oldest = mod.readUserMessages(s, {order: 'oldest', limit: 2});
    const tight = mod.readUserMessages(s, {maxChars: 150, perMessageChars: 120});
    report.cases.u1 = {
      seqs: list.messages.map((m) => m.seq), expected: [long, nudge, real],
      totals: {messages: list.totalMessages, substantive: list.totalSubstantive},
      excludedSnapshots: [memo, retired, checkpoint].filter((seq) => list.messages.some((m) => m.seq === seq)),
      indexOnlyText: indexOnly.messages.every((m) => m.text === ''),
      oldestFirstTwo: oldest.messages.map((m) => m.seq), nextOffset: oldest.nextOffset,
      tight: {entries: tight.messages.length, used: tight.budget.usedChars, budget: tight.budget.pageChars,
        truncated: tight.budget.truncatedMessages, allHaveOpening: tight.messages.every((m) => m.text.length > 0)},
      longChars: list.messages.find((m) => m.seq === long).chars, longTrueChars: longText.length,
    };
    if (JSON.stringify(report.cases.u1.seqs) !== JSON.stringify([long, nudge, real])) throw new Error('enumeration is not the real-user set, newest first');
    if (report.cases.u1.excludedSnapshots.length !== 0) throw new Error('a plugin snapshot was counted as the user');
    if (list.totalMessages !== 3 || list.totalSubstantive !== 2) throw new Error(`header counts wrong: ${JSON.stringify(report.cases.u1.totals)}`);
    if (list.messages.find((m) => m.seq === nudge).substantive) throw new Error('a bare nudge was called a requirement');
    if (!report.cases.u1.indexOnlyText) throw new Error('withText:false still returned text');
    if (JSON.stringify(report.cases.u1.oldestFirstTwo) !== JSON.stringify([real, nudge])) throw new Error('oldest-first ordering is wrong');
    if (oldest.nextOffset !== 2) throw new Error('paging did not announce the next offset');
    if (tight.messages.length !== 3) throw new Error('a tight budget dropped an entry');
    if (!tight.messages.every((m) => m.text.length > 0)) throw new Error('a tight budget emptied an opening');
    if (tight.budget.usedChars > 150) throw new Error('page budget exceeded');
    if (report.cases.u1.longChars !== longText.length) throw new Error('a truncated message reported the wrong true length');
    if (!list.messages.find((m) => m.seq === long).truncated) throw new Error('a shortened message did not say so');
  }

  // ── U2: the candidate carries the words ───────────────────────────────────
  const spanSession = () => {
    const s = mk();
    const inside = user(s, '第一条要求：压缩时必须保留用户原话，别改写我的约束。');
    for (let i = 0; i < 12; i++) filler(s, 'early' + i);
    const live = user(s, '继续');
    for (let i = 0; i < 9; i++) filler(s, 'tail' + i);
    return {s, inside, live};
  };
  {
    const {s, inside, live} = spanSession();
    const list = mod.listCandidates(s);
    const candidate = list.candidates[0];
    const embedded = candidate.userMessages.find((m) => m.seq === inside);
    const embeddedChars = list.candidates.reduce((sum, c) => sum + c.userMessages.reduce((k, m) => k + m.text.length, 0), 0);
    report.cases.u2 = {
      spanSeqs: candidate.sourceSeqs.length, insideInSpan: candidate.sourceSeqs.includes(inside), liveProtected: !candidate.sourceSeqs.includes(live),
      embeddedSeqs: candidate.userMessages.map((m) => m.seq), substantiveUserSeqs: candidate.substantiveUserSeqs,
      opening: embedded && embedded.text.slice(0, 24), embeddedChars, shareBudget: mod.USER_MESSAGE_LIST_CHARS,
    };
    if (!embedded) throw new Error('the candidate did not embed its span user message');
    if (!embedded.text.startsWith('第一条要求：压缩时必须保留用户原话')) throw new Error('the embedded text is not the user opening');
    if (candidate.sourceSeqs.includes(live)) throw new Error('the live user input entered a span');
    if (JSON.stringify(candidate.substantiveUserSeqs) !== JSON.stringify(mod.readSpanUserInput(s, candidate.sourceSeqs).substantiveUserSeqs))
      throw new Error('the listing and the write-time gate disagree about the user seqs');
    if (candidate.userMessages.some((m) => !candidate.sourceSeqs.includes(m.seq))) throw new Error('an embedded message is not part of the span');
    if (embeddedChars > mod.USER_MESSAGE_LIST_CHARS) throw new Error('the listing exceeded its embed budget');

    // ── U3: write the summary from those words, then find them again ────────
    const request = {operationId: 'um-probe-1', candidateId: candidate.candidateId, snapshotId: candidate.snapshotId,
      sourceSeqs: candidate.sourceSeqs,
      summary: {summary: '已验证的压缩摘要。', requirements: [{origin: 'user', text: embedded.text.slice(0, 40), sourceRefs: [inside]}]}};
    const preview = await mod.previewCompaction(deps, s, request);
    if (preview.mode !== 'preview' || preview.writes !== 0) throw new Error('preview is not a zero-write dry run');
    if (!preview.spanUserMessages.substantiveUserSeqs.includes(inside)) throw new Error('preview did not name the user node it must cover');
    if (!preview.commitReady) throw new Error('a summary built from the embedded text did not pass the gain gate');
    const outcome = await mod.compactWithSummary(deps, s, request);
    if (outcome.receipt.status !== 'committed') throw new Error(`commit did not land: ${JSON.stringify(outcome.receipt)}`);

    const after = mod.readUserMessages(s).messages.find((m) => m.seq === inside);
    const restored = mod.readAll(mod.buildBlockIndex(s), 'b:' + inside);
    const reproposed = mod.listCandidates(s).candidates.some((c) => c.sourceSeqs.includes(inside));
    report.cases.u3 = {
      previewSeqs: preview.spanUserMessages.seqs, commitReady: preview.commitReady,
      receipt: {status: outcome.receipt.status, durability: outcome.receipt.durability},
      after: after && {onSurface: after.onSurface, shadowedBy: after.shadowedBy, truncated: after.truncated},
      restoredEqualsOriginal: restored.text === '第一条要求：压缩时必须保留用户原话，别改写我的约束。',
      reproposed, replacementMistakenForUser: mod.readUserMessages(s).messages.some((m) => m.seq === (after && after.shadowedBy)),
    };
    if (!after) throw new Error('a compacted user message vanished from the listing');
    if (after.onSurface) throw new Error('a compacted user message still claims to be on the surface');
    if (typeof after.shadowedBy !== 'number') throw new Error('the listing did not name the summary that replaced it');
    if (!report.cases.u3.restoredEqualsOriginal) throw new Error('the original is not byte-for-byte readable after compaction');
    if (reproposed) throw new Error('a shadowed user message is still proposed for compression');
    if (report.cases.u3.replacementMistakenForUser) throw new Error('the replacement node was mistaken for the user');
  }

  fs.mkdirSync(OUT, {recursive: true});
  fs.writeFileSync(path.join(OUT, 'probe-user-messages.json'), JSON.stringify(report, null, 2));
  const failed = report.steps.filter((s) => !s.ok);
  console.log('── user messages probe (U1–U3) ──');
  console.log(`steps    : ${report.steps.length - failed.length}/${report.steps.length} ok`);
  for (const [name, value] of Object.entries(report.cases)) console.log(`${name.padEnd(4)}: ${JSON.stringify(value).slice(0, 240)}`);
  console.log('report → scripts/out/probe-user-messages.json');
  if (failed.length > 0) process.exit(1);
})().catch((err) => {
  try {
    fs.mkdirSync(OUT, {recursive: true});
    fs.writeFileSync(path.join(OUT, 'probe-user-messages.json'), JSON.stringify(report, null, 2));
  } catch { /* the exit code stays the signal */ }
  console.error(`probe failed: ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err}`);
  process.exit(1);
});
