'use strict';
const assert = require('node:assert/strict');

/**
 * #10 validation-layer assertions: one case per measured defect, C1-C8.
 *
 * The pre-existing 48 tests are regression cover for behaviour that already
 * existed — reverting these fixes would leave every one of them green. These
 * assertions are the ones that fail when the fix is undone, so "tsc clean +
 * suite green" stops being the only thing standing behind the change.
 *
 * Measured on 2026-10-08, the two batches that motivated C3/C4 each returned
 * `commits: 0` with a single `items[3]` / `items[1]` complaint; the deadlock in
 * C2 was satisfied by citing seq 3187 (`forge-context-retired`, "上下文计量提示
 * 已更新。") as a user requirement, and it committed.
 */
module.exports = async function testValidationLayer(t, {mod, ctx, seam, deps}) {
  const llm = await seam('dsh-llm');
  let n = 0;

  const assistant = (text, content) => ({
    turn: 1, step: 1,
    message: {
      ...llm.createAssistantMessage({content: content ?? [{type: 'text', text}]}),
      source: {kind: 'model', provider: 'test', model: 'offline'},
    },
    stream: [],
    usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0},
  });
  const userMessage = (text, kind) => llm.createUserMessage({content: [{type: 'text', text}], source: {kind}});

  /**
   * A session with no user node yet: each case appends its own, in the position
   * that matters. The live user input is protected wherever it sits, so cases
   * place the boundary node last and the span nodes in the middle.
   */
  const mk = () => {
    const s = ctx.sessions.create('vl-' + (++n), {meta: {cwd: __dirname, agentPreset: 'forge'}});
    s.append('turn/start', {turn: 1});
    s.append('step/start', {turn: 1, step: 1});
    s.append('system/message', {turn: 1, step: 1, message: llm.createSystemMessage('Offline validation-layer fixture')}, {surfaceOp: 'append'});
    return {
      s,
      user: (text, kind = 'user') => s.append('user/message', userMessage(text, kind), {surfaceOp: 'append'}).seq,
      // A complete tool exchange whose call node carries no text: the measured C7
      // shape (seq 3483). The call must be paired — an unmatched call is not
      // admitted to the surface at all, so there would be nothing to declare.
      //
      // `arguments` is a JSON STRING, not an object: that is the shape the kernel
      // itself persists (session log seq 15/20/74/82). A tool-call block holding
      // an object makes `tokenMeter.estimateMessage` return NaN, which poisons
      // `shadowedTokenCount` and turns the summary event into a JSON-guard
      // refusal. Measured 2026-10-20 — this fixture only surfaced once a span
      // containing tool calls was actually committed.
      call: () => {
        const callId = 'call-vl-' + n;
        const args = JSON.stringify({command: 'echo hi'});
        const seq = s.append('assistant/message', assistant('', [{type: 'tool-call', id: callId, name: 'pwsh', arguments: args}]), {surfaceOp: 'append'}).seq;
        const event = s.append('tool/call', {turn: 1, step: 1, name: 'pwsh', callId, arguments: args});
        s.append('tool/result', {turn: 1, step: 1, message: {role: 'tool', id: 'result-' + callId, isError: false, content: [{type: 'text', text: 'hi'}], source: {kind: 'tool', callId}, toolCallId: callId}}, {surfaceOp: 'append', sourceEventSeqs: [event.seq]});
        return seq;
      },
    };
  };
  const bulk = (s, count, tag) => {
    for (let i = 0; i < count; i++)
      s.append('assistant/message', assistant('Evidence ' + tag + i + ' ' + 'historical text '.repeat(200)), {surfaceOp: 'append'});
  };
  const request = (candidate, operationId, summary) => ({
    operationId, candidateId: candidate.candidateId, snapshotId: candidate.snapshotId,
    sourceSeqs: candidate.sourceSeqs, summary,
  });
  const spanUser = (s, candidate) => mod.readSpanUserInput(s, candidate.sourceSeqs);

  await t.test('C1: user input is source.kind==="user" only, and a content-free nudge demands nothing', () => {
    assert.equal(mod.MIN_SUBSTANTIVE_USER_CHARS, 8, 'the threshold is exported calibration, not a hidden constant');
    const {s, user} = mk();
    const retired = user('此处的旧记忆快照已失效。', 'memo-recall-retired');
    const retiredContext = user('上下文计量提示已更新。', 'forge-context-retired');
    const nudge = user('.');
    const real = user('Keep the single compression owner');
    user('继续');
    const seen = mod.readSpanUserInput(s, [retired, retiredContext, nudge, real, 0, 99999]);
    assert.deepEqual(seen.userSeqs, [nudge, real], 'a plugin snapshot wearing the user role is not a user message; unknown seqs are skipped');
    assert.deepEqual(seen.substantiveUserSeqs, [real], 'a one-character nudge carries nothing to retain, the real line does');
  });

  await t.test('C2: a nudge-only span commits with no origin=user entry — the deadlock is gone', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    const nudge = user('.');
    bulk(s, 6, 'b');
    user('继续');
    bulk(s, 8, 'c');
    const candidate = mod.listCandidates(s).candidates[0];
    assert.ok(candidate, 'a candidate exists');
    assert.ok(candidate.sourceSeqs.includes(nudge), 'the nudge really is inside the span');
    const seen = spanUser(s, candidate);
    assert.equal(seen.userSeqs.length, 1, 'it is a real user node…');
    assert.deepEqual(seen.substantiveUserSeqs, [], '…that carries no retainable content');
    const outcome = await mod.compactWithSummary(deps, s, request(candidate, 'vl-nudge', {summary: 'Nudge-only span; nothing to retain from the user beyond the task already stated.'}));
    assert.equal(outcome.receipt.status, 'committed');
    assert.equal(outcome.quality.userOriginRequired, false, 'no demand is raised, so no source has to be invented to satisfy one');
    assert.equal(outcome.quality.userRequirements, 0);
  });

  await t.test('C2: origin=user must cite a real user node, not a retired snapshot wearing the user role', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    const real = user('Keep the single compression owner');
    bulk(s, 6, 'b');
    const counterfeit = user('上下文计量提示已更新。', 'forge-context-retired');
    bulk(s, 6, 'c');
    user('继续');
    bulk(s, 8, 'd');
    const candidate = mod.listCandidates(s).candidates[0];
    assert.deepEqual(spanUser(s, candidate).substantiveUserSeqs, [real], 'the real user node is what demands retention');
    assert.ok(candidate.sourceSeqs.includes(counterfeit), 'the retired snapshot sits inside the span — that is the hole');

    const before = s.seq;
    await assert.rejects(
      mod.compactWithSummary(deps, s, request(candidate, 'vl-no-user', {summary: 'No user requirement retained.'})),
      e => e.code === 'INVALID_SUMMARY' && e.detail.allRefusals.some(r => r.field === 'requirements'));
    await assert.rejects(
      mod.compactWithSummary(deps, s, request(candidate, 'vl-forge', {
        summary: 'Retained requirements.',
        requirements: [{origin: 'user', text: 'context metering notice', sourceRefs: [counterfeit]}],
      })),
      e => e.code === 'INVALID_SUMMARY'
        && e.detail.allRefusals.some(r => r.field === 'requirements[0].sourceRefs' && (r.invalidRefs ?? []).includes(counterfeit)));
    assert.equal(s.seq, before, 'both refusals wrote nothing — which is exactly why they must not cost maintenance budget');

    const ok = await mod.compactWithSummary(deps, s, request(candidate, 'vl-real-user', {
      summary: 'Retained requirements.',
      requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [real]}],
    }));
    assert.equal(ok.receipt.status, 'committed', 'the same claim pointing at the real user node passes');
    assert.equal(ok.quality.userOriginRequired, true);
    assert.equal(ok.quality.userRequirements, 1);
  });

  await t.test('C3/C4: one refusal names every bad item and lists the ones that passed', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    user('Keep the single compression owner');
    bulk(s, 12, 'b');
    user('边界快照', 'memo-recall');
    bulk(s, 14, 'c');
    user('继续');
    bulk(s, 8, 'd');
    const list = mod.listCandidates(s);
    assert.ok(list.candidates.length >= 2, 'a protected injection splits the surface into two candidate runs');
    const [runA, runB] = list.candidates;
    assert.deepEqual(spanUser(s, runB).userSeqs, [], 'run B has no user node, so it demands nothing');
    assert.equal(spanUser(s, runA).substantiveUserSeqs.length, 1, 'run A carries the real user node');

    // Every item bad: one round trip names both, and nothing is written.
    const before = s.seq;
    await assert.rejects(
      mod.compactBatchWithSummaries(deps, s, [
        request(runA, 'vl-batch-a', {summary: 'Run A without the user requirement.'}),
        request(runB, 'vl-batch-b', {summary: 'Run B.', evidenceRefs: [{path: 'docs/x.md', validity: 'bogus'}]}),
      ]),
      e => {
        assert.equal(e.code, 'INVALID_SUMMARY');
        assert.match(e.message, /items\[0\]/, 'the first broken item is named');
        assert.match(e.message, /items\[1\]/, 'and so is the second — discovering bad items one per call is the C3 cost');
        assert.match(e.message, /2\/2 项预检未通过/);
        assert.deepEqual(e.detail.rejected.map(r => r.index), [0, 1]);
        assert.deepEqual(e.detail.rejectedItems, [0, 1]);
        assert.deepEqual(e.detail.validItems, [], 'neither item passed');
        return true;
      });
    assert.equal(s.seq, before, 'a refused preflight writes nothing — the atomicity the report asked to keep');

    // R3-2: one item bad no longer holds the good ones hostage. The good item
    // commits in the SAME call; the bad one is named and is the only thing the
    // caller rewrites. (Measured: the #10 atomicity made an 8-item batch pay
    // 7 summary rewrites per retry.)
    const partialResult = await mod.compactBatchWithSummaries(deps, s, [
      request(runA, 'vl-batch-a2', {summary: 'Run A without the user requirement.'}),
      request(runB, 'vl-batch-b2', {summary: 'Run B carried no user content.'}),
    ]);
    assert.equal(partialResult.partial, true);
    assert.equal(partialResult.outcomes.length, 1, 'the good item committed immediately');
    assert.equal(partialResult.outcomes[0].receipt.status, 'committed');
    assert.equal(partialResult.outcomes[0].receipt.operationId, 'vl-batch-b2');
    assert.deepEqual(partialResult.rejected.map(r => r.index), [0]);
    assert.equal(partialResult.rejected[0].field, 'requirements', 'the refusal names the field to fix');
    assert.deepEqual(partialResult.remainingOperationIds, ['vl-batch-a2'], 'only the unfixed item remains');

    // The fixed item is resubmitted alone and commits; nothing else to redo.
    const resubmitted = await mod.compactBatchWithSummaries(deps, s, [
      request(runA, 'vl-batch-a3', {
        summary: 'Run A with the user requirement retained.',
        requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [spanUser(s, runA).substantiveUserSeqs[0]]}],
      }),
    ]);
    assert.equal(resubmitted.partial, undefined);
    assert.equal(resubmitted.outcomes.length, 1);
    assert.equal(resubmitted.outcomes[0].receipt.status, 'committed');
    assert.deepEqual(resubmitted.remainingOperationIds, []);
  });

  await t.test('C5: candidate liveness follows span identity, not task progress', () => {
    const snap = (over = {}) => ({
      sessionId: 's', replaceGeneration: 1, logTailSeq: 10, surfaceHash: 'h',
      userAdmissionSeq: {state: 'known', value: 7},
      forge: {state: 'known', value: {focusRevision: 3, bindingRevision: 2}},
      todos: [{id: 1, status: 'doing'}],
      ...over,
    });
    const progress = {todos: [{id: 2, status: 'done'}], forge: {state: 'known', value: {focusRevision: 9, bindingRevision: 8}}};
    assert.equal(mod.computeSpanId(snap()), mod.computeSpanId(snap(progress)),
      'advancing a task is the work the span is about; it must not invalidate the candidate');
    assert.equal(mod.computeSpanId(snap()), mod.computeSpanId(snap({replaceGeneration: 42, logTailSeq: 99})),
      'nor may another candidate committing, which bumps the session-wide replacement generation');
    assert.notEqual(mod.computeSnapshotId(snap()), mod.computeSnapshotId(snap(progress)),
      'the session snapshot still tracks progress, because that is what it is for');
    assert.notEqual(mod.computeSpanId(snap()), mod.computeSpanId(snap({userAdmissionSeq: {state: 'known', value: 8}})),
      'a new real user input is the one thing that does invalidate the span');
    assert.notEqual(mod.computeSpanId(snap()), mod.computeSpanId(snap({sessionId: 'other'})));
  });

  await t.test('C6: zero-write refusals are exempt from the failure budget and give the wall clock back', () => {
    const read = (tokens) => mod.readPressure({requestTokens: tokens, windowTokens: 1000000, outputReserveTokens: 8192, source: 'mock', routeKey: 'test/model'});
    assert.deepEqual([...mod.ZERO_WRITE_REFUSALS].sort(),
      ['EVIDENCE_STALE', 'INVALID_SPAN', 'INVALID_SUMMARY', 'NO_GAIN', 'PROTECTED_RANGE']);
    assert(!mod.ZERO_WRITE_REFUSALS.has('NO_MEASURED_GAIN'),
      'an unconfirmed or unmeasured gain is a real failure, not a provably-zero-write refusal');

    // maxFailures is 3. Generation 1 hit its 10-minute ceiling on 2 rejections
    // plus 1 commit; under the old accounting four refusals were unreachable.
    let now = 1000;
    const refused = new mod.AutoTidy(() => now);
    refused.observe(read(360000));
    assert(refused.start());
    for (const code of ['INVALID_SUMMARY', 'INVALID_SPAN', 'NO_GAIN', 'PROTECTED_RANGE'])
      refused.failed('preflight refused: ' + code, {code});
    assert.equal(refused.view().budget.failuresCharged, 0, 'refusals never charge the failure budget');
    assert.equal(refused.view().budget.refusalsExempt, 4);
    assert.equal(refused.view().failureHistory.length, 0);
    assert.equal(refused.view().refusalHistory.length, 4);
    assert(refused.active(), 'four zero-write refusals do not end the run');
    refused.failed('transport died', {code: 'BATCH_FAILED'});
    assert.equal(refused.view().budget.failuresCharged, 1, 'a failure that may have written still charges');

    // The refund is clock-only: it must not fabricate work that did not happen.
    let clock = 1000;
    const refunded = new mod.AutoTidy(() => clock);
    refunded.observe(read(360000));
    assert(refunded.start());
    clock = 421000;
    assert.equal(refunded.refundZeroWrite(1000, clock), 420000, 'exactly the refused window comes back');
    assert.equal(refunded.view().budget.refundedMs, 420000);
    assert.deepEqual(
      {steps: refunded.view().steps, failures: refunded.view().budget.failuresCharged, refusals: refunded.view().budget.refusalsExempt},
      {steps: 0, failures: 0, refusals: 0},
      'refunding time must not refund counters');
    clock = 1000 + 600000;
    refunded.step('after-refund');
    assert(refunded.active(), 'the window the refusal ate is still open at the old deadline');
    clock = 421000 + 600000;
    refunded.step('window-closed');
    assert.equal(refunded.view().phase, 'paused', 'and it closes at the shifted deadline');
    assert.equal(new mod.AutoTidy(() => 0).refundZeroWrite(0, 5000), 0, 'an inactive run refunds nothing');
  });

  await t.test('WP12: submittable equals what compact actually does, for every listed candidate', async () => {
    // The defect this pins: the listing ran the pairing guards only, never the
    // slice check, so `submittable: true` could coexist with `INVALID_SPAN`.
    // Measured 2026-10-19 — an 8/8 batch was refused AFTER eight summaries were
    // authored, while `candidates` had reported every one of them submittable.
    //
    // Rebuilt per attempt because a commit rewrites the surface: comparing the
    // listing against the commit on ONE session would measure the rewrite, not
    // the verdict. Same fixture, same ranking, so index i is the same candidate.
    const build = () => {
      const {s, user} = mk();
      bulk(s, 6, 'a');
      user('Keep the single compression owner');
      bulk(s, 6, 'b');
      user('边界快照', 'memo-recall');   // protected: this is what splits the runs
      bulk(s, 6, 'c');
      user('继续');
      bulk(s, 8, 'd');
      return s;
    };
    // A summary whose only job is to clear the semantic gate, so a refusal here
    // can only be the span verdict.
    const draftFor = (candidate) => {
      const refs = candidate.userMessages.filter(m => m.substantive);
      return {
        summary: 'Verified investigation of this span; the compression owner and the agreed requirements are retained.',
        ...(refs.length ? {requirements: refs.map(m => ({origin: 'user', text: m.text, sourceRefs: [m.seq]}))} : {}),
      };
    };

    const opener = build();
    const list = mod.listCandidates(opener);
    assert.ok(list.candidates.length >= 2, 'a protected injection splits the surface into several runs');
    for (const candidate of list.candidates) {
      const verdict = mod.admitVerdict(opener, candidate);
      assert.equal(candidate.submittable, verdict.ok,
        `listing and admission disagree for ${candidate.candidateId}: `
          + JSON.stringify({submittable: candidate.submittable, blockedBy: candidate.blockedBy,
            verdict: verdict.ok ? 'admitted' : verdict.reason}));
      if (!verdict.ok) {
        assert.deepEqual(candidate.blockedBy, [verdict.reason],
          'a blocked candidate names the exact reason the commit would give');
      }
    }

    // The end-to-end promise: what the listing says is what a commit does.
    for (let i = 0; i < list.candidates.length; i += 1) {
      const s = build();
      const candidate = mod.listCandidates(s).candidates[i];
      const before = s.seq;
      const attempt = mod.compactWithSummary(deps, s, request(candidate,
        'vl-wp12-' + i, draftFor(candidate)));
      if (candidate.submittable) {
        const outcome = await attempt;
        assert.equal(outcome.receipt.status, 'committed',
          `listed submittable, and it must commit: ${candidate.candidateId}`);
      } else {
        await assert.rejects(attempt, e => {
          assert.notEqual(e.code, 'INVALID_SUMMARY', 'a summary-shape refusal would mask the span verdict');
          return true;
        }, `listed blocked (${candidate.blockedBy.join(',')}), so the commit must refuse too`);
        assert.equal(s.seq, before, 'and the refusal is still zero-write');
      }
    }
  });

  await t.test('WP12: a candidate carrying structureOnlySeqs really commits — 2026-10-19 8/8 refused after the summaries', async () => {
    const {s, user, call} = mk();
    bulk(s, 6, 'a');
    const keep = user('Keep the single compression owner');
    bulk(s, 4, 'b');
    // A tool-call-only node inside the span. This is the shape that was never
    // submittable on 2026-10-19: `structureOnlySeqs` non-empty meant INVALID_SPAN
    // at commit while the listing said submittable: true.
    const structureOnly = call();
    bulk(s, 4, 'c');
    user('继续');
    bulk(s, 8, 'd');

    const candidate = mod.listCandidates(s).candidates.find(c => c.structureOnlySeqs.length > 0);
    assert.ok(candidate, 'the fixture really produces a candidate with a body-less node');
    assert.ok(candidate.structureOnlySeqs.includes(structureOnly), 'and that node is the tool call');
    assert.equal(candidate.submittable, true, 'a pure run is submittable even when it holds structure-only nodes');

    const outcome = await mod.compactWithSummary(deps, s, request(candidate, 'vl-wp12-structure', {
      summary: 'Structural evidence reviewed; the single compression owner is retained.',
      requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [keep]}],
    }));
    assert.equal(outcome.receipt.status, 'committed',
      'the exact candidate class that used to be un-submittable now commits; got '
        + JSON.stringify({status: outcome.receipt.status, durability: outcome.receipt.durability,
          error: outcome.receipt.error}));
    assert.ok(outcome.receipt.shadowedSeqs.includes(structureOnly),
      'and the body-less node was shadowed with the rest of the span, not left behind');
  });

  await t.test('C7: a listed seq with no readable block is declared, not silently missing', () => {
    const {s, user, call} = mk();
    bulk(s, 6, 'a');
    user('Keep the single compression owner');
    bulk(s, 4, 'b');
    const structureOnly = call();
    bulk(s, 4, 'c');
    user('继续');
    bulk(s, 8, 'd');
    const list = mod.listCandidates(s);
    const candidate = list.candidates[0];
    assert.ok(candidate.sourceSeqs.includes(structureOnly),
      'the tool-call-only node is part of the span and must still be echoed back verbatim; got '
        + JSON.stringify({structureOnly, sourceSeqs: candidate.sourceSeqs, structureOnlySeqs: candidate.structureOnlySeqs, surface: [...s.surface.nodes]}));
    assert.ok(candidate.structureOnlySeqs.includes(structureOnly), 'and it is declared as carrying no readable content');
    const index = mod.buildBlockIndex(s);
    assert.equal(index.bySeq.has(structureOnly), false, 'read cannot resolve it: candidate seqs and readable blocks are different sets');
    const page = mod.readPage(index, {blockId: structureOnly});
    assert.equal(page.items.length, 0);
    assert.match(page.invalid?.detail ?? '', /structureOnlySeqs/, 'read answers with the reason instead of an empty page');
    assert.match(list.structureOnlyNote, /structureOnlySeqs/);
    assert.match(list.userOriginPolicy, /source\.kind/);
  });

  await t.test('N1: candidateId alone previews — the span:/snap: deadlock is gone, and refusals name the field', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    const real = user('Keep the single compression owner');
    bulk(s, 6, 'b');
    user('继续');
    bulk(s, 8, 'c');
    const list = mod.listCandidates(s);
    const candidate = list.candidates[0];

    // The measured failure: a caller following "sourceSeqs/snapshotId 可省略"
    // submitted candidateId only (or an explicit empty seq list) and hit the
    // candidate gate with []. The backfill must treat [] as absent.
    const resolvedEmpty = mod.resolveCompactParams(s, {candidateId: candidate.candidateId, sourceSeqs: [], operationId: 'vl-preview-1'});
    assert.deepEqual(resolvedEmpty.sourceSeqs, candidate.sourceSeqs, 'an explicit empty sourceSeqs is backfilled from the issued candidate');
    assert.equal(resolvedEmpty.snapshotId, candidate.snapshotId);
    const resolvedBare = mod.resolveCompactParams(s, {candidateId: candidate.candidateId, operationId: 'vl-preview-2'});
    assert.deepEqual(resolvedBare.sourceSeqs, candidate.sourceSeqs, 'candidateId alone resolves the whole span');

    // The dry run itself now works end to end with the backfilled params.
    const preview = await mod.previewCompaction(deps, s, {...resolvedBare, summary: {summary: 'Dry run of the whole span with the user requirement retained.',
      requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [real]}]}});
    assert.equal(preview.mode, 'preview');
    assert.equal(preview.writes, 0);

    // The other measured failure: submitting the status snap: id. The refusal
    // must name the field and explain the two identities instead of a generic
    // "no longer current".
    const snapId = mod.computeSnapshotId(mod.readContextSnapshot(s));
    await assert.rejects(
      mod.previewCompaction(deps, s, {...request(candidate, 'vl-preview-3', {summary: 'x'}), snapshotId: snapId}),
      e => e.code === 'STALE_SNAPSHOT' && e.detail.mismatch === 'snap-vs-span' && e.detail.reportedByStatus === snapId
        && /span:/.test(e.message) && /snap:/.test(e.message));

    // A wrong seq list names sourceSeqs with both values; an unknown id names itself.
    await assert.rejects(
      mod.previewCompaction(deps, s, {...request(candidate, 'vl-preview-4', {summary: 'x'}), sourceSeqs: [candidate.sourceSeqs[0]]}),
      e => e.code === 'STALE_SNAPSHOT' && e.detail.mismatch === 'sourceSeqs'
        && Array.isArray(e.detail.submittedSeqs) && Array.isArray(e.detail.issuedSeqs));
    await assert.rejects(
      mod.previewCompaction(deps, s, {operationId: 'vl-preview-5', candidateId: 'cand:deadbeef', snapshotId: candidate.snapshotId, sourceSeqs: candidate.sourceSeqs, summary: {summary: 'x'}}),
      e => e.code === 'STALE_SNAPSHOT' && e.detail.mismatch === 'unknown-candidateId');
  });

  await t.test('N2: the step/idle gates charge steps-refusals, while steps keeps counting every attempt', () => {
    const read = (tokens) => mod.readPressure({requestTokens: tokens, windowTokens: 1000000, outputReserveTokens: 8192, source: 'mock', routeKey: 'test/model'});
    let now = 1000;
    const tidy = new mod.AutoTidy(() => now);
    tidy.observe(read(360000));
    assert(tidy.start());
    // maxSteps is 48: 48 attempts that all end in zero-write refusals used to
    // close the window with zero real work done.
    //
    // The codes alternate because P1's circuit breaker stops a run after
    // maxConsecutiveRefusals of the SAME code — that guard is about one bad
    // input being retried blindly, not about a run whose every attempt meets
    // some refusal. Alternating keeps this case measuring the step accounting
    // it is named for instead of tripping the breaker.
    const codes = ['INVALID_SUMMARY', 'NO_GAIN', 'PROTECTED_RANGE', 'INVALID_SPAN'];
    for (let i = 0; i < mod.TIDY_LIMITS.maxSteps; i++) {
      tidy.step('attempt-' + i);
      tidy.failed('preflight refused', {code: codes[i % codes.length]});
    }
    const view = tidy.view();
    assert.equal(view.steps, mod.TIDY_LIMITS.maxSteps, 'steps still counts every attempt honestly');
    assert.equal(view.budget.stepsCharged, 0, 'the gate charges none of them');
    assert(tidy.active(), 'a run made only of refusals keeps its whole step quota');
    now = 1000 + 600000 + 1;
    tidy.step('time-up');
    assert.equal(tidy.view().phase, 'paused', 'the wall-clock ceiling is untouched by the accounting change');
  });

  await t.test('N3: quality speaks one name for the user seqs — substantiveUserSeqs', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    const real = user('Keep the single compression owner');
    bulk(s, 6, 'b');
    user('继续');
    bulk(s, 8, 'c');
    const candidate = mod.listCandidates(s).candidates[0];
    const outcome = await mod.compactWithSummary(deps, s, request(candidate, 'vl-n3', {summary: 'Span with the user requirement retained.',
      requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [real]}]}));
    assert.equal(outcome.receipt.status, 'committed');
    assert.equal('spanUserSeqs' in outcome.quality, false, 'the duplicate alias is gone');
    assert.deepEqual(outcome.quality.substantiveUserSeqs, [real], 'one field, same name as the candidates surface');
  });

  await t.test('R3-1: an inherited user constraint no longer deadlocks a small fragment', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'p');
    const real = user('Keep the single compression owner');
    bulk(s, 6, 'q');
    user('.');
    bulk(s, 8, 'r');
    const parent = mod.listCandidates(s).candidates[0];
    assert.ok(parent.sourceSeqs.includes(real), 'the parent span really contains the user node');
    const committedParent = await mod.compactWithSummary(deps, s, request(parent, 'vl-r3-parent', {summary: 'Parent span with the user requirement retained.',
      requirements: [{origin: 'user', text: 'Keep the single compression owner', sourceRefs: [real]}]}));
    assert.equal(committedParent.receipt.status, 'committed');
    // The visible checkpoint node is the user/message event whose
    // source.kind is 'compact-checkpoint' — NOT the compaction/summary event
    // the blockId points at.
    const checkpointSeq = [...s.snapshotEvents()].reverse().find(e =>
      e.data && e.data.source && e.data.source.kind === 'compact-checkpoint').seq;

    bulk(s, 5, 'frag');
    user('继续');
    const list = mod.listCandidates(s);
    const fragment = list.candidates.find(c => c.sourceSeqs.includes(checkpointSeq));
    assert.ok(fragment, 'a candidate run contains the checkpoint node');
    assert.equal(fragment.sourceSeqs.includes(real), false, 'the parent user seq is NOT in the fragment — the measured deadlock');
    assert.equal(spanUser(s, fragment).substantiveUserSeqs.length, 0, 'the fragment carries no substantive user node of its own (the "." nudge may ride along, carrying nothing)');
    // Old behaviour: the host-merged inherited entry cited `real`, the
    // anti-forgery gate demanded a THIS-span user seq, and no agent tool could
    // rewrite the merged entry — four fragments stayed uncompactable forever.
    // New: the parent ledger already proved `real`; the fragment commits.
    const outcome = await mod.compactWithSummary(deps, s, request(fragment, 'vl-r3-frag', {summary: 'Fragment carrying the inherited user constraint via the parent ledger.'}));
    assert.equal(outcome.receipt.status, 'committed');
    assert.ok(outcome.quality.inheritedRequirements >= 1, 'the inherited constraint survived, not dropped');
    assert.ok(outcome.quality.retainedRequirements >= 1);
  });

  await t.test('R3-3: a refusal shows what the accused node is — no read round trip', async () => {
    const {s, user} = mk();
    bulk(s, 6, 'a');
    const counterfeit = user('上下文计量提示已更新。', 'forge-context-retired');
    bulk(s, 6, 'b');
    user('.');
    bulk(s, 8, 'c');
    const candidate = mod.listCandidates(s).candidates[0];
    await assert.rejects(
      mod.compactWithSummary(deps, s, request(candidate, 'vl-r3-accuse', {
        summary: 'Span text.', requirements: [{origin: 'user', text: 'context metering notice', sourceRefs: [counterfeit]}],
      })),
      e => {
        const refusal = e.detail.allRefusals.find(r => r.field === 'requirements[0].sourceRefs');
        assert.ok(refusal, 'the anti-forgery refusal is present');
        assert.ok(refusal.accused.some(a => a.seq === counterfeit && a.producer === 'forge-context-retired' && a.excerpt.includes('上下文计量提示')),
          'the accused node identifies itself: kind/producer/excerpt');
        assert.match(refusal.message, /被指认节点/, 'and the message quotes it inline');
        return true;
      });
    // The empty-set conclusion is spoken out loud, with the excerpt still attached.
    const direct = mod.reviewSummary({summary: 'x', requirements: [{origin: 'user', text: 'claim', sourceRefs: [42]}]}, {
      sourceSeqs: [42], sourceHash: 'h', sourceRefs: [], parentBlockIds: [],
      spanContainsUserInput: false, userInputSeqs: [], substantiveUserSeqs: [], inheritedUserSeqs: [],
      describeSeq: seq => ({kind: 'assistant', excerpt: 'node ' + seq}),
      spanHalted: false, hostTaskRefs: [],
    });
    const spoken = direct.refusals.find(r => r.field === 'requirements[0].sourceRefs');
    assert.ok(spoken, 'the forged entry is refused');
    assert.match(spoken.message, /空集/, 'an empty user set says the conclusion instead of hiding it');
    assert.equal(spoken.accused[0].excerpt, 'node 42');
  });

  await t.test('R3-4/R3-6b: freshness is stated at issue time and the batch is projectable', () => {
    const {s, user} = mk();
    bulk(s, 6, 'a'); user('.'); bulk(s, 8, 'b'); user('继续'); bulk(s, 4, 'c');
    const list = mod.listCandidates(s);
    assert.match(list.spanPolicy, /userAdmissionSeq/, 'what kills a candidate is written down where the candidate is issued');
    assert.match(list.spanPolicy, /read\/search/, 'and so is what never does');
    assert.ok(list.projection.netSavingIfAllCommitted > 0);
    assert.ok(list.projection.estimatedVisibleAfter < list.inventory.visibleTokens, 'the caller can plan where the surface lands instead of measuring after the fact');
  });

  await t.test('R3-6a: poor value is graded even when it passes the hard gate', () => {
    const seen = new Set();
    for (let L = 100; L <= 4000; L += 100) {
      const g = mod.estimateGain(1000, 'x'.repeat(L));
      const expected = g.ratio >= 0.6 ? 'good' : g.ratio >= 0.35 ? 'marginal' : 'poor';
      assert.equal(g.valueVerdict, expected, `L=${L} ratio=${g.ratio}`);
      assert.equal(g.costNote !== undefined, expected !== 'good', `costNote presence L=${L}`);
      seen.add(expected);
    }
    assert.ok(seen.has('good') && seen.has('marginal') && seen.has('poor'), 'all three grades are reachable: ' + [...seen]);
  });

  await t.test('WP13: 抽取器只认有路径形状的串——枚举、PID 串、转义残片、半截路径一律拒绝', () => {
    // 本组四个样本全部来自 2026-10-20 那次熔断的真实报错清单。
    for (const noise of ['/get/list/run', '/user/call/bulk', '/slice/off-surface/empty/system-head', '/3412/54284/24988',
                         'n:\\n\\n1.', 'e:\\n1.', 'g:\\n1.', 'C:\\Users', 'C:\\Users\\szou5\\...', '...auto-tidy.ts\\']) {
      assert.equal(mod.normalisePathToken(noise), null, `noise must not become a token: ${JSON.stringify(noise)}`);
    }
    // 端到端同样要干净：正则 → 形状校验整条链路都不能留下噪声。
    for (const noise of ['/get/list/run', '/3412/54284/24988', 'n:\\n\\n1.', 'C:\\Users']) {
      assert.deepEqual(mod.extractHardTokens([noise]), [], `end-to-end extraction must stay empty: ${JSON.stringify(noise)}`);
    }
    // 真路径仍然要抽出来，否则「修好噪声」的代价是「丢掉真信息」。
    assert.equal(mod.normalisePathToken('C:\\Users\\szou5\\Desktop\\code\\work\\dsh-forge-context\\src\\summary.ts'),
      'C:\\Users\\szou5\\Desktop\\code\\work\\dsh-forge-context\\src\\summary.ts');
    assert.equal(mod.normalisePathToken('/tmp/src/a.ts'), '/tmp/src/a.ts');
    assert.equal(mod.normalisePathToken('C:\\Users\\szou5\\Desktop，'), 'C:\\Users\\szou5\\Desktop', '尾部中文标点要剥掉而不是整条丢弃');
  });

  await t.test('WP13: 硬令牌由程序附加进摘要尾部，模型不写也照样通过', async () => {
    const {s, user} = mk();
    // 正文里塞进真令牌（路径/版本/常量/哈希），制造「模型没抄」的最坏情形。
    // Use the real hash of a real path in this fixture. A made-up hash next to
    // an existing path is, by the liveness contract, a dead token and SHOULD be
    // filtered; the old literal was testing the wrong side of the probe.
    const hash = require('node:crypto').createHash('sha256')
      .update(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'summary.ts')))
      .digest('hex');
    s.append('assistant/message', assistant(`修改 C:\\Users\\szou5\\Desktop\\code\\work\\dsh-forge-context\\src\\summary.ts，升到 v8.5.1，常量 HARD_TOKEN_MIN_COVERAGE，哈希 ${hash}。`), {surfaceOp: 'append'});
    bulk(s, 8, 'a');
    user('Keep the single compression owner');
    bulk(s, 6, 'b');
    const candidate = mod.listCandidates(s).candidates[0];
    // 摘要正文刻意一个令牌都不提——旧闸门在这里必拒（覆盖率 0%）。
    const outcome = await mod.compactWithSummary(deps, s, request(candidate, 'vl-wp13-auto', {
      summary: '候选覆盖了压缩插件的改动与验证过程；具体标识符由程序附加，正文不重复。',
    }));
    assert.equal(outcome.receipt.status, 'committed', 'no hand-transcription should be required');
    const tokens = outcome.summaryBlock.hardTokens ?? [];
    const values = tokens.map(t => t.value);
    assert.ok(values.includes('src/summary.ts') || values.some(v => v.endsWith('summary.ts')), 'the real path is retained by the program: ' + JSON.stringify(values));
    assert.ok(values.includes('v8.5.1'), 'version retained');
    assert.ok(values.includes('HARD_TOKEN_MIN_COVERAGE'), 'constant retained');
    assert.ok(values.includes(hash), 'hex64 retained');

    // 区块与抽取结果逐字一致，且真的出现在序列化文本里。
    const review = mod.reviewSummary(
      {summary: '正文同样不提任何令牌。'},
      {sourceSeqs: [1], sourceHash: 'h', sourceRefs: [], parentBlockIds: [], spanContainsUserInput: false, spanHalted: false, hostTaskRefs: [],
       shadowedRanges: [[1, 1]], nodeTexts: new Map([[1, `见 C:\\Users\\szou5\\Desktop\\code\\work\\dsh-forge-context\\src\\summary.ts 与 v8.5.1。`]])});
    assert.equal(review.refusals.length, 0, '模型没抄令牌也不再被拒：' + JSON.stringify(review.refusals));
    const block = review.block;
    assert.ok((block.hardTokens ?? []).length > 0, 'the program attached the tokens itself');
    const rendered = mod.serializeHardTokenBlock(block.hardTokens);
    assert.match(rendered, /—— 硬令牌（程序自动保留，非模型转录）——/, 'block announces what it is');
    assert.ok(mod.serializeSummary(block).text.includes(rendered), 'and the serialized summary really carries it');
  });

  await t.test('WP15: pinned 只答 seq 与 reason，原文由程序从 nodeTexts 填', async () => {
    const first = '一开始我要的是把压缩阈值按 1M 窗口算，别拿 500K 当分母。';
    const ctx = {sourceSeqs: [1, 2], sourceHash: 'h', sourceRefs: [], parentBlockIds: [], spanContainsUserInput: true, spanHalted: false, hostTaskRefs: [],
      substantiveUserSeqs: [1], shadowedRanges: [[1, 2]], nodeTexts: new Map([[1, first], [2, '第二条']])};
    const base = {summary: '把阈值分母改成窗口。', requirements: [{origin: 'user', text: '阈值按 1M 窗口算', sourceRefs: [1]}]};

    // ① 修复的本体：不抄 text，只给 seq 与 reason 就通过。
    const bare = mod.reviewSummary({...base, pinned: [{seq: 1, reason: 'first-user-message'}]}, ctx);
    assert.equal(bare.refusals.length, 0, '作者不再转抄原文：' + JSON.stringify(bare.refusals));
    assert.equal(bare.block.pinned[0].text, first, '原文由程序填，且与 nodeTexts 逐字一致');

    // ② 旧调用方自带正确文本：照样通过，不该记成「程序改过」。
    const same = mod.reviewSummary({...base, pinned: [{seq: 1, reason: 'first-user-message', text: first}]}, ctx);
    assert.equal(same.refusals.length, 0, JSON.stringify(same.refusals));
    assert(!same.completedByHost.includes('pinned'), '文本本来就对，谈不上纠正');

    // ③ 旧调用方自带错文本：不再拒绝（旧实现报 is not verbatim），改以原文为准并留痕。
    const wrong = mod.reviewSummary({...base, pinned: [{seq: 1, reason: 'first-user-message', text: '抄错的版本'}]}, ctx);
    assert.equal(wrong.refusals.length, 0, '抄错不再是一道拒：' + JSON.stringify(wrong.refusals));
    assert.equal(wrong.block.pinned[0].text, first, '以原文为准，不采纳抄错的文本');
    assert(wrong.completedByHost.includes('pinned'), '纠正过要留痕，不能静默改写');

    // ④ pin 一个不在 span 里的 seq：拿不到原文，仍须拒绝（这是唯一剩下的真实错误）。
    const outside = mod.reviewSummary({...base, pinned: [{seq: 99, reason: 'first-user-message'}]}, ctx);
    assert(outside.refusals.some(r => r.field === 'pinned'), 'span 外的 seq 不能凭空 pin');
  });
};
