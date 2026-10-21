// CC03 probe: original-text search and paging, against real sessions.
//
//   node scripts/run-probe.mjs cc03-history
//
// Every case runs the BUILT bundle (dist/index.js) against real Session objects
// and, for the compaction cases, against a REAL SESSION LOG decoded through the
// official codec. Nothing here is asserted about a fixture's shape that was not
// first measured elsewhere:
//
//   * the `compaction/*` write sequence is the one probe-cc01-commit recorded
//     the host producing (start -> summary -> replacement -> end), and the real
//     logs add the aborted variant (`compaction/end` carrying `error`);
//   * the `image` block shape is the corpus measurement (38 instances across
//     124 session directories);
//   * the attachment store layout is the two-level content-addressed path
//     verified by hashing a blob and comparing it to its own filename.
//
// WHAT IS SYNTHETIC IS LABELLED SYNTHETIC. The 100KB single-message case in A13
// does not exist in this machine's corpus -- the largest real text block is
// 53,757 chars -- so it is built here and reported as synthetic. Presenting it
// as a real recovery would be the kind of evidence this project exists to
// avoid.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { seam, seamDir } = require('./lib/kernel.cjs');
const { findSessionLogs, readSessionLog } = require('./lib/session-log.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
const SESSIONS_ROOT = 'C:/Users/szou5/.dsh/sessions';
const report = { generatedAt: new Date().toISOString(), steps: [], cases: {} };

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

/** Count UTF-16 surrogates that are not part of a valid pair. */
function loneSurrogates(text) {
  let lone = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else lone++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      lone++;
    }
  }
  return lone;
}

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);
  const {
    buildBlockIndex, readPage, readAll, searchSession, CorpusCache,
    attachmentPath, resolveAttachment, summarizeAttachments, parseContentAddress,
    PAGE_CHAR_BUDGET, DEFAULT_MAX_CHARS, DEFAULT_MAX_TOKENS, sliceSafe,
  } = mod;
  report.exports = Object.keys(mod).sort();

  const cordis = await seam('cordis');
  const sessionMod = await seam('dsh-session');
  const projMod = await seam('dsh-session-projection');
  const meterMod = await seam('dsh-token-meter');
  const llm = await seam('dsh-llm');

  const ctx = new cordis.Context();
  await ctx.plugin(sessionMod.SessionStore);
  await ctx.plugin(projMod.SessionProjectionRegistry);
  await ctx.plugin(meterMod.TokenMeter);
  await settle();

  const meter = ctx.get('tokenMeter');
  // The HOST's own estimator, so the page header can honestly say
  // `tokenSource: 'host'` instead of falling back to the plugin's guess.
  const hostEstimate = (text) => meter.estimateMessage(llm.createUserMessage({ content: [{ type: 'text', text }] }));

  const sess = (id) => ctx.sessions.create(id, { meta: { cwd: process.cwd(), agentPreset: 'forge' } });

  // ── fixture: a plain session with known, findable text ────────────────────
  const alpha = sess('cc03-alpha');
  await settle();
  alpha.append('turn/start', { turn: 1 });
  alpha.append('step/start', { turn: 1, step: 1 });
  alpha.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYSTEM cc03 alpha') }, { surfaceOp: 'append' });
  const ALPHA_USER = 'the sentinel word in alpha is quokka and it must be findable';
  alpha.append('user/message', llm.createUserMessage({
    content: [{ type: 'text', text: ALPHA_USER }], source: { kind: 'user' },
  }), { surfaceOp: 'append' });
  const ALPHA_TOOL = `tool output line\n${'filler '.repeat(400)}\nEND-OF-ALPHA-TOOL-RESULT`;
  alpha.append('tool/result', {
    turn: 1, step: 1, message: llm.createUserMessage({
      content: [{ type: 'text', text: ALPHA_TOOL }], source: { kind: 'tool', callId: 'call_alpha' },
    }),
  }, { surfaceOp: 'append' });

  const alphaIndex = buildBlockIndex(alpha);
  report.cases.alphaIndex = {
    sessionId: alphaIndex.sessionId,
    blocks: alphaIndex.blocks.length,
    kinds: alphaIndex.blocks.map((b) => b.kind),
    totalEvents: alphaIndex.totalEvents,
    nonTextEvents: alphaIndex.nonTextEvents,
    totalChars: alphaIndex.totalChars,
    logVersion: alphaIndex.logVersion,
  };

  // ── A11: explicit re-reads return the body, never a "you read this" stub ──
  {
    const cases = {};
    const blockOf = (kind, nth = 0) => alphaIndex.blocks.filter((b) => b.kind === kind)[nth] || null;
    const userBlock = blockOf('user');
    const toolBlock = blockOf('tool-result');
    cases.blockSeqs = alphaIndex.blocks.map((b) => ({ seq: b.seq, kind: b.kind, chars: b.chars }));

    const textOf = (page) => page.items.map((i) => i.text).join('');
    if (!userBlock) throw new Error('fixture: no user block to test');
    const first = readPage(alphaIndex, { blockId: userBlock.blockId }, { estimateTokens: hostEstimate });
    const second = readPage(alphaIndex, { blockId: userBlock.blockId }, { estimateTokens: hostEstimate });
    cases.sameBlockTwice = {
      blockId: userBlock.blockId,
      firstOk: first.items.length > 0,
      identical: textOf(first) === textOf(second),
      // `readPage` reads forward until the budget is spent, so a page starting
      // at one block legitimately carries on into the next. The claim to check
      // is therefore "the FIRST item is the block that was asked for, in full",
      // not "the page equals that block" -- measured: comparing the whole page
      // against the single block reported false for a 60-char block whose page
      // continued into a 2842-char tool result.
      firstItemMatchesBlock: first.items.length > 0 && first.items[0].text === userBlock.text,
      pageSpansFollowingBlocks: first.items.length > 1,
      pageChars: textOf(first).length,
      blockChars: userBlock.chars,
      secondChars: textOf(second).length,
      marker: /quokka/.test(textOf(second)),
    };

    // A tool result must come back as its own bytes; blueprint §7.2 forbids
    // letting a fileDiff-style cache answer with "previous read" instead.
    if (toolBlock) {
      const tool = readAll(alphaIndex, toolBlock.blockId, { estimateTokens: hostEstimate });
      cases.toolResultBody = {
        blockId: toolBlock.blockId,
        equalsOriginal: tool.text === toolBlock.text,
        hasTail: /END-OF-ALPHA-TOOL-RESULT/.test(tool.text),
        hasHead: /^tool output line/.test(tool.text),
        chars: tool.text.length,
        pages: tool.pages,
        // Read it again: an explicit request must never be answered from a
        // "you already read this" memo.
        againEqualsOriginal: readAll(alphaIndex, toolBlock.blockId, { estimateTokens: hostEstimate }).text === toolBlock.text,
      };
    } else {
      cases.toolResultBody = { error: 'fixture: no tool-result block' };
    }

    // An address that names nothing must SAY so, instead of returning an empty
    // body that reads like an empty block.
    const nowhere = readPage(alphaIndex, { blockId: 'b:99999' }, { estimateTokens: hostEstimate });
    cases.unknownBlockId = {
      items: nowhere.items.length,
      invalid: nowhere.invalid ? nowhere.invalid.reason : null,
      nextAction: nowhere.invalid ? nowhere.invalid.nextAction : null,
    };
    report.cases.A11 = cases;
  }

  // ── A12: two sessions must not share visibility ──────────────────────────
  {
    const beta = sess('cc03-beta');
    await settle();
    beta.append('turn/start', { turn: 1 });
    beta.append('step/start', { turn: 1, step: 1 });
    beta.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYSTEM cc03 beta') }, { surfaceOp: 'append' });
    const SHARED_PATH = 'C:/Users/szou5/Desktop/code/work/shared-target.txt';
    beta.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: `beta read ${SHARED_PATH} and saw BETA-ONLY-MARKER` }], source: { kind: 'user' },
    }), { surfaceOp: 'append' });

    const betaIndex = buildBlockIndex(beta);
    const cache = new CorpusCache();
    const inAlpha = searchSession(alphaIndex, 'BETA-ONLY-MARKER', { cache });
    const inBeta = searchSession(betaIndex, 'BETA-ONLY-MARKER', { cache });
    // Same *path* in both sessions, to make the isolation claim concrete.
    alpha.append('tool/result', {
      turn: 1, step: 1, message: llm.createUserMessage({
        content: [{ type: 'text', text: `alpha read ${SHARED_PATH} and saw ALPHA-ONLY-MARKER` }], source: { kind: 'tool', callId: 'call_path' },
      }),
    }, { surfaceOp: 'append' });
    const alpha2 = buildBlockIndex(alpha);
    const pathInBeta = searchSession(betaIndex, 'ALPHA-ONLY-MARKER', { cache });
    const pathInAlpha = searchSession(alpha2, 'ALPHA-ONLY-MARKER', { cache });

    // Cache invalidation must be per-session, and driven by the log revision
    // rather than a clock.
    const cachedAgain = searchSession(alpha2, 'ALPHA-ONLY-MARKER', { cache });
    cache.invalidate('cc03-beta');
    const alphaStillCached = searchSession(alpha2, 'ALPHA-ONLY-MARKER', { cache });

    report.cases.A12 = {
      sharedPath: SHARED_PATH,
      crossSessionLeak: { alphaSeesBetaMarker: inAlpha.hits.length, betaSeesOwnMarker: inBeta.hits.length },
      samePathDifferentSessions: { betaSeesAlphaMarker: pathInBeta.hits.length, alphaSeesOwnMarker: pathInAlpha.hits.length },
      cacheStates: { first: pathInAlpha.header.corpus, again: cachedAgain.header.corpus, afterInvalidate: alphaStillCached.header.corpus },
      cacheSize: cache.size,
      // Every item must declare itself a log record, with the time the host
      // recorded it -- so a caller cannot present it as the file's CURRENT
      // content after something outside DSH changed the file.
      historicalMarking: (() => {
        const page = readPage(alpha2, { blockId: 'b:3' }, { estimateTokens: hostEstimate });
        const times = alpha2.blocks.map((b) => b.sourceRef.time);
        return {
          items: page.items.length,
          allHistorical: page.items.every((i) => i.historical === true),
          recordedAtPresent: page.items.every((i) => typeof i.recordedAt === 'number'),
          recordedAtMatchesEvent: page.items.every((i) => times.includes(i.recordedAt)),
        };
      })(),
      // Freshness: mutate the log and confirm the cache rebuilds rather than
      // serving the old corpus.
      freshness: null,
    };

    alpha.append('user/message', llm.createUserMessage({
      content: [{ type: 'text', text: 'a later message mentions the word NARWHAL' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' });
    const alpha3 = buildBlockIndex(alpha);
    const before = searchSession(alpha2, 'NARWHAL', { cache });
    const after = searchSession(alpha3, 'NARWHAL', { cache });
    report.cases.A12.freshness = {
      beforeHits: before.hits.length,
      beforeCorpus: before.header.corpus,
      afterHits: after.hits.length,
      afterCorpus: after.header.corpus,
      logVersionMoved: alpha3.logVersion.eventCount !== alpha2.logVersion.eventCount,
    };
  }

  // ── A13: long text, Chinese, surrogates, budgets, attachments ────────────
  {
    const cases = {};

    // (a) SYNTHETIC 100KB single message -- labelled, because the real corpus
    // tops out at 53,757 chars and claiming otherwise would be a false report.
    const big = sess('cc03-big');
    await settle();
    big.append('turn/start', { turn: 1 });
    big.append('step/start', { turn: 1, step: 1 });
    big.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYSTEM cc03 big') }, { surfaceOp: 'append' });
    const unit = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const bigText = Array.from({ length: Math.ceil(102_400 / unit.length) }, (_, i) => `${String(i).padStart(6, '0')}:${unit}`).join('\n').slice(0, 102_400);
    const appended = record('cc03-big: 100KB assistant/message', () => big.append('assistant/message', {
      turn: 1, step: 1, stream: [], usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      message: llm.createAssistantMessage({ content: [{ type: 'text', text: bigText }], source: { kind: 'model', provider: 'probe', model: 'synthetic' } }),
    }, { surfaceOp: 'append' }));

    if (appended.ok) {
      const bigIndex = buildBlockIndex(big);
      const bigBlock = bigIndex.blocks.find((b) => b.chars > 100_000);
      cases.synthetic100k = {
        synthetic: true,
        realCorpusMaxChars: 53_757,
        appendedChars: bigText.length,
        indexedChars: bigBlock ? bigBlock.chars : 0,
        exactRoundTrip: bigBlock ? readAll(bigIndex, bigBlock.blockId, { estimateTokens: hostEstimate }).text === bigText : false,
      };
      // Walk every page and check the three budget claims.
      let cursor;
      let pages = 0;
      let chars = 0;
      let maxPage = 0;
      let overBudget = 0;
      let overTokens = 0;
      let maxPageTokens = 0;
      let totalTokens = 0;
      let minBody = Infinity;
      let maxBody = 0;
      for (;;) {
        const page = readPage(bigIndex, cursor ? { cursor } : { blockId: bigBlock.blockId }, { estimateTokens: hostEstimate });
        pages++;
        const size = JSON.stringify(page).length;
        if (size > maxPage) maxPage = size;
        if (size > PAGE_CHAR_BUDGET + 64) overBudget++;
        // The host's own estimate, not the plugin's: §7.2 says the token budget
        // is measured by the host, so an over-count here would be a real defect
        // rather than an artefact of a pessimistic fallback.
        if (page.header.estTokens > DEFAULT_MAX_TOKENS) overTokens++;
        if (page.header.estTokens > maxPageTokens) maxPageTokens = page.header.estTokens;
        totalTokens += page.header.estTokens;
        if (page.header.chars < minBody) minBody = page.header.chars;
        if (page.header.chars > maxBody) maxBody = page.header.chars;
        chars += page.header.chars;
        if (page.header.exhausted || !page.header.nextCursor) break;
        cursor = page.header.nextCursor;
        if (pages > 5000) throw new Error('runaway paging');
      }
      cases.synthetic100k.paging = {
        pages, totalChars: chars, maxPageChars: maxPage, overBudget, budget: PAGE_CHAR_BUDGET,
        overTokens, maxPageTokens, totalTokens, tokenBudget: DEFAULT_MAX_TOKENS,
        minBodyChars: minBody, maxBodyChars: maxBody, bodyBudget: DEFAULT_MAX_CHARS,
      };
    } else {
      cases.synthetic100k = { appended: false, error: String(appended.error && appended.error.message).slice(0, 300) };
    }

    // (b) Chinese text, and (c) dense surrogate pairs straddling boundaries.
    const cjk = sess('cc03-cjk');
    await settle();
    cjk.append('turn/start', { turn: 1 });
    cjk.append('step/start', { turn: 1, step: 1 });
    cjk.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYSTEM cc03 cjk') }, { surfaceOp: 'append' });
    const cjkText = '施工图分层读取与精简版本。'.repeat(900) + '收尾标记终';
    cjk.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: cjkText }], source: { kind: 'user' } }), { surfaceOp: 'append' });
    // Every character is a surrogate PAIR, so any naive byte/unit boundary
    // lands mid-pair and the snapping has to actually work.
    const emojiText = '\u{1F600}\u{1F41B}\u{1F433}'.repeat(3000) + 'END';
    cjk.append('user/message', llm.createUserMessage({ content: [{ type: 'text', text: emojiText }], source: { kind: 'user' } }), { surfaceOp: 'append' });

    const cjkIndex = buildBlockIndex(cjk);
    const cjkBlock = cjkIndex.blocks.find((b) => b.text.includes('收尾标记终'));
    const emojiBlock = cjkIndex.blocks.find((b) => b.text.includes('\u{1F433}'));
    if (!cjkBlock || !emojiBlock) throw new Error('fixture: could not locate the CJK and emoji blocks');
    const cjkRound = readAll(cjkIndex, cjkBlock.blockId, { estimateTokens: hostEstimate });
    const emojiRound = readAll(cjkIndex, emojiBlock.blockId, { estimateTokens: hostEstimate });
    cases.multibyte = {
      cjkOriginalChars: cjkText.length,
      cjkRoundTrip: cjkRound.text === cjkText,
      cjkLoneSurrogates: loneSurrogates(cjkRound.text),
      cjkPages: cjkRound.pages,
      emojiOriginalChars: emojiText.length,
      emojiRoundTrip: emojiRound.text === emojiText,
      emojiLoneSurrogates: loneSurrogates(emojiRound.text),
      emojiPages: emojiRound.pages,
      // A direct check of the primitive: a cut placed exactly between a high
      // and a low surrogate must not emit either half alone.
      snapProbe: (() => {
        const text = 'ab\u{1F600}cd';
        return {
          rawSliceMidPair: loneSurrogates(text.slice(0, 3)),
          snappedSliceMidPair: loneSurrogates(sliceSafe(text, 0, 3)),
          snappedStart: loneSurrogates(sliceSafe(text, 3, 5)),
        };
      })(),
    };

    // (d) A real attachment: shape from the corpus, bytes from the store.
    const REAL_ID = 'sha256:999e3161b461f4455c093bca6363694a260a38df9ae934c3d766a41838b5e81d';
    const att = sess('cc03-attach');
    await settle();
    att.append('turn/start', { turn: 1 });
    att.append('step/start', { turn: 1, step: 1 });
    att.append('system/message', { turn: 1, step: 1, message: llm.createSystemMessage('SYSTEM cc03 attach') }, { surfaceOp: 'append' });
    att.append('tool/result', {
      turn: 1, step: 1,
      message: llm.createUserMessage({
        content: [
          { type: 'text', text: 'the screenshot shows a filled-in form' },
          { type: 'image', attachment: { attachmentId: REAL_ID, mediaType: 'image/png', width: 1680, height: 945, bytes: 127782, name: '01_form_filled.png' } },
        ],
        source: { kind: 'tool', callId: 'call_img' },
      }),
    }, { surfaceOp: 'append' });
    const attIndex = buildBlockIndex(att);
    const attBlock = attIndex.blocks.find((b) => b.attachments.length > 0);
    const attPage = attBlock ? readPage(attIndex, { blockId: attBlock.blockId }, { estimateTokens: hostEstimate }) : null;
    const verified = resolveAttachment({ attachmentId: REAL_ID, mediaType: 'image/png', name: '01_form_filled.png', bytes: 127782, width: 1680, height: 945 }, { verify: true });
    const missing = resolveAttachment({ attachmentId: `sha256:${'0'.repeat(64)}`, mediaType: 'image/png', name: null, bytes: null, width: null, height: null }, { verify: true });
    const traversal = attachmentPath('sha256:../../../../windows/win.ini');
    const shortHex = attachmentPath('sha256:abc');
    cases.attachments = {
      indexedAttachments: attBlock ? attBlock.attachments.length : 0,
      refSurvivesRead: attPage ? attPage.items.some((i) => i.attachments.some((a) => a.attachmentId === REAL_ID)) : false,
      // No caption, no OCR: the item's text is the message's own prose only.
      textOnlyIsProse: attPage ? attPage.items.map((i) => i.text).join('') === 'the screenshot shows a filled-in form' : false,
      verified: { state: verified.state, bytes: verified.actualBytes, digest: verified.actualDigest ? verified.actualDigest.slice(0, 16) : null },
      missingBlob: { state: missing.state, reason: missing.reason },
      pathTraversalRejected: traversal === null,
      shortHexRejected: shortHex === null,
      parsedAddress: parseContentAddress(REAL_ID) ? parseContentAddress(REAL_ID).slice(0, 16) : null,
      summary: summarizeAttachments(attBlock ? attBlock.attachments : [], { verify: true }),
    };

    report.cases.A13 = cases;
  }

  // ── real compacted log: the originals must survive the summary ───────────
  {
    const logs = findSessionLogs(SESSIONS_ROOT);
    const withMulti = [];
    for (const entry of logs) {
      const log = await readSessionLog(entry.path);
      if (!log.decode.ok) continue;
      const summaries = log.events.filter((e) => e.type === 'compaction/summary').length;
      if (summaries >= 2) withMulti.push({ entry, log, summaries });
    }
    withMulti.sort((a, b) => b.summaries - a.summaries);
    report.cases.realCompacted = { candidates: withMulti.length, sessions: [] };

    const host = sessionMod;
    for (const candidate of withMulti.slice(0, 3)) {
      const { entry, log } = candidate;
      const attempt = record(`restore real session ${entry.sessionId}`, () =>
        host.Session.create(log.decode.headerId, log.events, log.header, log.inheritedEventCount));
      if (!attempt.ok) {
        report.cases.realCompacted.sessions.push({ sessionId: entry.sessionId, restored: false, error: String(attempt.error && attempt.error.message).slice(0, 200) });
        continue;
      }
      const real = attempt.value;
      const index = buildBlockIndex(real);
      const summaries = index.blocks.filter((b) => b.kind === 'summary');
      const lastSummary = summaries[summaries.length - 1];
      const shadowedTargets = lastSummary ? index.blocks.filter((b) => b.shadowedBy === lastSummary.seq) : [];
      const hidden = shadowedTargets.filter((b) => !b.onSurface);
      const probeBlock = hidden.find((b) => b.kind === 'tool-result') || hidden[0] || null;
      let recovered = null;
      if (probeBlock) {
        const full = readAll(index, probeBlock.blockId, { estimateTokens: hostEstimate });
        recovered = {
          blockId: probeBlock.blockId,
          kind: probeBlock.kind,
          onSurface: probeBlock.onSurface,
          shadowedBy: probeBlock.shadowedBy,
          chars: probeBlock.chars,
          roundTrip: full.text === probeBlock.text,
          // The block must be IN the log and OUT of the surface at once -- that
          // split is the entire reason this index is built from the log.
          inLog: index.bySeq.has(probeBlock.seq),
          inSurface: real.surface.nodes.includes(probeBlock.seq),
          searchFindsIt: (() => {
            const needle = probeBlock.text.slice(0, 40).split('\n')[0].trim();
            if (needle.length < 8) return null;
            const page = searchSession(index, needle);
            return { needle, hits: page.hits.length, hitsIncludeBlock: page.hits.some((h) => h.blockId === probeBlock.blockId) };
          })(),
        };
      }
      report.cases.realCompacted.sessions.push({
        sessionId: entry.sessionId,
        restored: true,
        events: index.totalEvents,
        blocks: index.blocks.length,
        summaries: summaries.length,
        summarySeqs: summaries.map((s) => s.seq),
        lastSummaryShadowed: lastSummary ? lastSummary.shadowedSeqs.length : 0,
        shadowedBlocksInIndex: shadowedTargets.length,
        shadowedHiddenFromSurface: hidden.length,
        recovered,
      });
    }
  }

  fs.mkdirSync(OUT, { recursive: true });
  const failed = report.steps.filter((s) => !s.ok);
  report.summary = {
    steps: report.steps.length,
    failed: failed.length,
    failedSteps: failed.map((s) => ({ step: s.step, error: s.error })),
  };
  fs.writeFileSync(path.join(OUT, 'probe-cc03-history.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({
    report: 'scripts/out/probe-cc03-history.json',
    steps: report.summary.steps,
    failed: report.summary.failed,
    failedSteps: report.summary.failedSteps,
    alphaIndex: report.cases.alphaIndex,
    A11: report.cases.A11,
    A12: report.cases.A12,
    A13: report.cases.A13,
    realCompacted: report.cases.realCompacted,
  }, null, 1));
})().catch((error) => {
  console.error(error && error.stack);
  process.exit(1);
});
