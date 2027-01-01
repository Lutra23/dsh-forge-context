/**
 * Host regressions for generalized memo-recall supersession.
 *
 * These use the real Session/LLM kernel so the ordering of user/message,
 * memo-recall, turn boundaries and the official region writer are all real.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const seam = (name) => import('./kernel-session-compat.mjs').then((m) => m.loadKernelModule(name));
const text = (value) => [{type: 'text', text: value}];

test('host: a user memo before its own user message stays protected until a different user turn arrives', async () => {
  const [{Session}, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const session = new Session('host-user-memo');
  session.append('turn/start', {turn: 1});
  session.append('step/start', {turn: 1, step: 1});

  const ownUser = llm.createUserMessage({source: {kind: 'user'}, content: text('the memo belongs to this turn')});
  const memoSeq = session.append('user/message', llm.createUserMessage({
    source: {kind: 'memo-recall', version: 1, boundaryKey: `user:${ownUser.id}`},
    content: text('recalled block'),
  }), {surfaceOp: 'append'}).seq;
  session.append('user/message', ownUser, {surfaceOp: 'append'});
  session.append('step/end', {turn: 1, step: 1});
  session.append('turn/end', {turn: 1, reason: {kind: 'completed'}});

  assert.equal(api.isSupersededMemo(session, session.eventAt(memoSeq)), false);
  assert.equal(api.protectedSource(session, memoSeq), 'memo-snapshot');
  assert.deepEqual(api.readContextSnapshot(session).memo, {
    state: 'known',
    value: {boundaryKey: `user:${ownUser.id}`, seq: memoSeq},
  });
  assert.throws(
    () => api.assertUnpinned(session, [memoSeq]),
    (error) => error.code === 'PROTECTED_RANGE',
  );

  session.append('turn/start', {turn: 2});
  session.append('step/start', {turn: 2, step: 1});
  const nextUser = session.append('user/message', llm.createUserMessage({
    source: {kind: 'user'},
    content: text('a genuinely new user turn'),
  }), {surfaceOp: 'append'});
  session.append('step/end', {turn: 2, step: 1});
  session.append('turn/end', {turn: 2, reason: {kind: 'completed'}});

  assert.equal(api.isSupersededMemo(session, session.eventAt(memoSeq)), true);
  assert.equal(api.protectedSource(session, memoSeq), null);
  assert.deepEqual(api.readContextSnapshot(session).memo, {state: 'absent'});
  assert.doesNotThrow(() => api.assertUnpinned(session, [memoSeq]));
  assert.ok(session.surface.nodes.includes(nextUser.seq), 'the latest real user turn remains on surface');
});

function closedMemoSession(Session, llm, id) {
  const session = new Session(id);
  session.append('turn/start', {turn: 1});
  session.append('step/start', {turn: 1, step: 1});
  const user = llm.createUserMessage({source: {kind: 'user'}, content: text('user constraint '.repeat(600))});
  const memoSeq = session.append('user/message', llm.createUserMessage({
    source: {kind: 'memo-recall', version: 1, boundaryKey: `user:${user.id}`},
    content: text('recalled '.repeat(40)),
  }), {surfaceOp: 'append'}).seq;
  const userSeq = session.append('user/message', user, {surfaceOp: 'append'}).seq;
  const assistantSeq = session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: llm.createAssistantMessage({
      content: text('analysis '.repeat(600)),
      source: {kind: 'model', provider: 'fixture', model: 'offline'},
    }),
    stream: [],
    usage: {},
  }, {surfaceOp: 'append'}).seq;
  session.append('step/end', {turn: 1, step: 1});
  session.append('turn/end', {turn: 1, reason: {kind: 'completed'}});
  session.append('turn/start', {turn: 2});
  session.append('step/start', {turn: 2, step: 1});
  const latest = session.append('user/message', llm.createUserMessage({
    source: {kind: 'user'},
    content: text('the next request moves the user boundary'),
  }), {surfaceOp: 'append'});
  session.append('step/end', {turn: 2, step: 1});
  session.append('turn/end', {turn: 2, reason: {kind: 'completed'}});
  return {session, memoSeq, userSeq, assistantSeq, latestSeq: latest.seq};
}

for (const tier of ['T1', 'T2']) {
  test(`host: ${tier} commits a superseded user memo without PROTECTED_RANGE`, async () => {
    const [{Session}, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
    const {session, memoSeq, userSeq, assistantSeq, latestSeq} = closedMemoSession(Session, llm, `host-memo-${tier}`);
    assert.equal(api.protectedSource(session, memoSeq), null);
    const count = (content) => JSON.stringify(content).length;
    const prepared = await api.prepare(session, {
      operationId: `host-memo-${tier}`,
      tier,
      seqs: [memoSeq, userSeq, assistantSeq],
      count,
    });
    const receipt = await api.submit(session, prepared, {flush: async () => true});
    assert.equal(receipt.status, 'committed', JSON.stringify(receipt.error ?? receipt));
    assert.equal(receipt.error, undefined);
    assert.ok(!session.surface.nodes.includes(memoSeq), 'the superseded memo folds into the checkpoint');
    assert.ok(!session.surface.nodes.includes(userSeq), 'the old user turn folds into the checkpoint');
    assert.ok(session.surface.nodes.includes(latestSeq), 'the latest user turn must survive');
  });
}

test('host: a later Forge boundary supersedes a stage memo without an in-place replace', async () => {
  const [{Session}, llm, api] = await Promise.all([seam('dsh-session'), seam('dsh-llm'), import('./dist/index.mjs')]);
  const session = new Session('host-forge-memo');
  session.append('turn/start', {turn: 1});
  session.append('step/start', {turn: 1, step: 1});
  const memoSeq = session.append('user/message', llm.createUserMessage({
    source: {kind: 'memo-recall', version: 1, boundaryKey: 'forge:hostproj:77:act-1'},
    content: text('stage memory block'),
  }), {surfaceOp: 'append'}).seq;
  assert.equal(api.protectedSource(session, memoSeq), 'memo-snapshot');
  assert.equal(api.readContextSnapshot(session).memo.state, 'known');

  session.append('todo/write', {
    todos: [],
    forge: true,
    forgeEvent: {
      type: 'forge/task-boundary',
      data: {projectId: 'hostproj', taskId: null, activationId: null, revision: 2},
    },
  });

  assert.equal(api.isSupersededMemo(session, session.eventAt(memoSeq)), true);
  assert.equal(api.protectedSource(session, memoSeq), null);
  assert.deepEqual(api.readContextSnapshot(session).memo, {state: 'absent'});
  assert.doesNotThrow(() => api.assertUnpinned(session, [memoSeq]));
});
