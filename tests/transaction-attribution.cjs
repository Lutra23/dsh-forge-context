'use strict';
const assert = require('node:assert/strict');

/**
 * Direct transaction attribution regression.
 *
 * These cases use a fake engine that only appends compaction lifecycle events
 * to a real Session. They do not need a model: the point is to prove that a
 * refusal's classification is based on THIS attempt's compactionId, not on the
 * whole `seq >= beforeSeq` window.
 */
module.exports = async function testTransactionAttribution(t, {mod, ctx, seam}) {
  const llm = await seam('dsh-llm');
  let n = 0;

  function fixture() {
    const s = ctx.sessions.create('tx-attr-' + (++n), {meta: {cwd: __dirname, agentPreset: 'forge'}});
    s.append('turn/start', {turn: 1});
    s.append('step/start', {turn: 1, step: 1});
    s.append('system/message', {turn: 1, step: 1, message: llm.createSystemMessage('Offline transaction fixture')}, {surfaceOp: 'append'});
    const assistant = s.append('assistant/message', {
      turn: 1,
      step: 1,
      message: {
        ...llm.createAssistantMessage({content: [{type: 'text', text: 'Historical evidence '.repeat(200)}]}),
        source: {kind: 'model', provider: 'test', model: 'offline'},
      },
      stream: [],
      usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0},
    }, {surfaceOp: 'append'});
    return {s, seq: assistant.seq};
  }

  function input(seq, operationId) {
    return {
      operationId,
      candidate: {candidateId: 'candidate-' + operationId, snapshotId: 'span:test', sourceSeqs: [seq]},
      summary: [{type: 'text', text: 'summary'}],
      provider: 'test',
      model: 'offline',
      maxTokens: 1,
      usage: {},
      summaryText: 'summary',
    };
  }

  await t.test('start+end(error) without summary is rejected, not needs-reconciliation', async () => {
    const {s, seq} = fixture();
    const id = 'tx-refusal-' + n;
    let endSeq = -1;
    const engine = {
      offerAuthoredSummary: () => () => {},
      compactRegion: async () => {
        s.append('compaction/start', {compactionId: id});
        endSeq = s.append('compaction/end', {compactionId: id, error: 'summary too large'}).seq;
        throw new mod.ForgeContextError('NO_GAIN', 'summary is not smaller', {nextAction: 'narrow-range'});
      },
    };
    const receipt = await mod.commitCompaction({engine, sessions: {flush: async () => true}}, s, input(seq, id));
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.durability, 'not-attempted');
    assert.equal(receipt.error.code, 'NO_GAIN');
    assert.equal(receipt.afterSeq, endSeq, 'afterSeq belongs to this attempt, not the whole window');
  });

  await t.test('failure before compaction/start is also a clean rejection', async () => {
    const {s, seq} = fixture();
    const id = 'tx-no-start-' + n;
    const before = s.seq;
    const engine = {
      offerAuthoredSummary: () => () => {},
      compactRegion: async () => {
        throw new mod.ForgeContextError('INVALID_SPAN', 'no start was written', {nextAction: 'refresh-candidates'});
      },
    };
    const receipt = await mod.commitCompaction({engine, sessions: {flush: async () => true}}, s, input(seq, id));
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.afterSeq, before);
  });

  await t.test('a summary plus a failed end stays needs-reconciliation', async () => {
    const {s, seq} = fixture();
    const id = 'tx-orphan-' + n;
    const engine = {
      offerAuthoredSummary: () => () => {},
      compactRegion: async () => {
        s.append('compaction/start', {compactionId: id});
        s.append('compaction/summary', {compactionId: id, shadowedSeqs: [seq], rawOutput: '{}'});
        s.append('compaction/end', {compactionId: id, error: 'commit failed after summary'});
        throw new mod.ForgeContextError('NO_GAIN', 'summary refused after write', {nextAction: 'narrow-range'});
      },
    };
    const receipt = await mod.commitCompaction({engine, sessions: {flush: async () => true}}, s, input(seq, id));
    assert.equal(receipt.status, 'needs-reconciliation');
    assert.equal(receipt.compactionId, id);
  });

  await t.test('unrelated traffic before start does not hide the attempt result', async () => {
    const {s, seq} = fixture();
    const id = 'tx-unrelated-' + n;
    let endSeq = -1;
    const engine = {
      offerAuthoredSummary: () => () => {},
      compactRegion: async () => {
        s.append('user/message', llm.createUserMessage({
          content: [{type: 'text', text: 'new user input'}],
          source: {kind: 'user'},
        }), {surfaceOp: 'append'});
        s.append('compaction/start', {compactionId: id});
        endSeq = s.append('compaction/end', {compactionId: id, error: 'summary refused'}).seq;
        throw new mod.ForgeContextError('NO_GAIN', 'summary refused', {nextAction: 'narrow-range'});
      },
    };
    const receipt = await mod.commitCompaction({engine, sessions: {flush: async () => true}}, s, input(seq, id));
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.afterSeq, endSeq, 'the unrelated user event is not counted as attempt progress');
  });

  await t.test('a clean start/summary/end is committed even with a result', async () => {
    const {s, seq} = fixture();
    const id = 'tx-clean-' + n;
    const engine = {
      offerAuthoredSummary: () => () => {},
      compactRegion: async () => {
        s.append('compaction/start', {compactionId: id});
        s.append('compaction/summary', {compactionId: id, shadowedSeqs: [seq], rawOutput: '{}'});
        s.append('compaction/end', {compactionId: id});
        return {shadowedRange: {start: seq, end: seq}, shadowedSeqs: [seq], shadowedTokenCount: 1};
      },
    };
    const receipt = await mod.commitCompaction({engine, sessions: {flush: async () => true}}, s, input(seq, id));
    assert.equal(receipt.status, 'committed');
    assert.equal(receipt.durability, 'confirmed');
    assert.equal(receipt.compactionId, id);
  });
};
