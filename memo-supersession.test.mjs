/**
 * Regression tests for generalized memo-recall supersession.
 *
 * The bug class: dsh-memo-recall may append a user-level memo snapshot before
 * the user message that belongs to it, and channel A may leave old snapshots on
 * the surface. Treating that own user message as "a newer user turn" would
 * release protection far too early; treating a later real user message as
 * irrelevant would pin the stale snapshot forever.
 */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  computeProtection,
  isSupersededMemo,
  isSupersededStageMemo,
  prepare,
  protectedSource,
  readContextSnapshot,
} from './dist/index.mjs';

const text = (value) => [{type: 'text', text: value}];
const event = (seq, type, data) => ({seq, type, data});

const memo = (seq, boundaryKey) => event(seq, 'user/message', {
  id: `memo-${seq}`,
  source: boundaryKey === undefined
    ? {kind: 'memo-recall', version: 1}
    : {kind: 'memo-recall', version: 1, boundaryKey},
  content: text('recalled memory block'),
});

const user = (seq, id) => event(seq, 'user/message', {
  ...(id === undefined ? {} : {id}),
  source: {kind: 'user'},
  content: text('user message '.repeat(40)),
});

const retired = (seq) => event(seq, 'user/message', {
  id: `retired-${seq}`,
  source: {kind: 'memo-recall-retired', form: 'retired'},
  content: text('·'),
});

const sessionOf = (events, surfaceSeqs) => ({
  id: 'memo-supersession-fixture',
  surface: {nodes: surfaceSeqs ?? events.map((item) => item.seq), replaceGeneration: 0},
  eventAt: (seq) => events.find((item) => item.seq === seq),
  snapshotEvents: () => [...events],
});

/** Only userAdmissionSeq (and recomputed surface hash) is consumed here. */
const protectionSnapshot = () => ({
  sessionId: 'memo-supersession-fixture',
  logTailSeq: 9,
  replaceGeneration: 0,
  surfaceHash: 'fixture',
  forge: {state: 'unavailable', reason: 'test'},
  todos: {state: 'unavailable', reason: 'test'},
  memo: {state: 'unavailable', reason: 'test'},
  userAdmissionSeq: {state: 'unavailable', reason: 'test'},
  routeKey: {state: 'unavailable', reason: 'test'},
  bound: false,
});

const reasonsAt = (protection, seq) =>
  protection.entries.find((entry) => entry.seq === seq)?.reasons ?? [];

test('user:<ownId> stays protected across its own immediately following user message', () => {
  const snapshot = memo(2, 'user:u1');
  const own = user(3, 'u1');
  const session = sessionOf([snapshot, own]);

  assert.equal(isSupersededMemo(session, snapshot), false);
  assert.equal(isSupersededStageMemo(session, snapshot), false, 'compat alias must share the rule');
  assert.equal(protectedSource(session, snapshot.seq), 'memo-snapshot');
  assert.ok(reasonsAt(computeProtection(session, protectionSnapshot()), snapshot.seq).includes('memo-snapshot'));
  assert.deepEqual(readContextSnapshot(session).memo, {
    state: 'known',
    value: {boundaryKey: 'user:u1', seq: snapshot.seq},
  });
});

test('a later DIFFERENT real user message supersedes the user memo and readMemoBinding goes absent', () => {
  const snapshot = memo(2, 'user:u1');
  const own = user(3, 'u1');
  const later = user(4, 'u2');
  const session = sessionOf([snapshot, own, later]);

  assert.equal(isSupersededMemo(session, snapshot), true);
  assert.equal(isSupersededStageMemo(session, snapshot), true);
  assert.equal(protectedSource(session, snapshot.seq), null);
  assert.equal(reasonsAt(computeProtection(session, protectionSnapshot()), snapshot.seq).includes('memo-snapshot'), false);
  assert.deepEqual(readContextSnapshot(session).memo, {state: 'absent'});
});

test('a later memo-recall supersedes the old one, while the newest live memo stays protected until its boundary moves', () => {
  const first = memo(2, 'user:u1');
  const ownFirst = user(3, 'u1');
  const second = memo(4, 'user:u2');
  const ownSecond = user(5, 'u2');
  const session = sessionOf([first, ownFirst, second, ownSecond]);

  assert.equal(isSupersededMemo(session, first), true);
  assert.equal(isSupersededMemo(session, second), false);
  assert.equal(protectedSource(session, first.seq), null);
  assert.equal(protectedSource(session, second.seq), 'memo-snapshot');
  const before = computeProtection(session, protectionSnapshot());
  assert.equal(reasonsAt(before, first.seq).includes('memo-snapshot'), false);
  assert.ok(reasonsAt(before, second.seq).includes('memo-snapshot'));
  assert.deepEqual(readContextSnapshot(session).memo, {
    state: 'known',
    value: {boundaryKey: 'user:u2', seq: second.seq},
  });

  // Once the newest memo's own turn is past, the binding must become absent.
  const moved = sessionOf([first, ownFirst, second, ownSecond, user(6, 'u3')]);
  assert.equal(isSupersededMemo(moved, second), true);
  assert.deepEqual(readContextSnapshot(moved).memo, {state: 'absent'});
});

test('memo-recall-retired supersedes the live user memo without an in-place replace', () => {
  const snapshot = memo(2, 'user:u1');
  const own = user(3, 'u1');
  const marker = retired(4);
  const session = sessionOf([snapshot, own, marker]);

  assert.equal(isSupersededMemo(session, snapshot), true);
  assert.equal(protectedSource(session, snapshot.seq), null);
  assert.equal(reasonsAt(computeProtection(session, protectionSnapshot()), snapshot.seq).includes('memo-snapshot'), false);
  assert.deepEqual(readContextSnapshot(session).memo, {state: 'absent'});
});

test('a later user with no id uses seq:<seq> as identity, matching the frozen contract', () => {
  const snapshot = memo(2, 'user:seq:3');
  const own = user(3); // no id -> identity seq:3, so it is the snapshot's own anchor
  const sameAnchor = sessionOf([snapshot, own]);
  assert.equal(isSupersededMemo(sameAnchor, snapshot), false);

  const moved = sessionOf([snapshot, own, user(4)]);
  assert.equal(isSupersededMemo(moved, snapshot), true);
});

test('a memo snapshot with no boundaryKey stays protected even when a later user arrives', () => {
  const snapshot = memo(2);
  const session = sessionOf([snapshot, user(3, 'u2')]);

  assert.equal(isSupersededMemo(session, snapshot), false);
  assert.equal(protectedSource(session, snapshot.seq), 'memo-snapshot');
  assert.ok(reasonsAt(computeProtection(session, protectionSnapshot()), snapshot.seq).includes('memo-snapshot'));
});

test('forge/todo stage supersession and the closedTodoKey mark remain unchanged', () => {
  const forgeMemo = memo(2, 'forge:proj:7:act-1');
  const open = sessionOf([forgeMemo]);
  assert.equal(isSupersededMemo(open, forgeMemo), false);
  assert.equal(isSupersededMemo(open, forgeMemo, 'todo:#1,forge:999@9'), false);
  assert.equal(isSupersededMemo(open, forgeMemo, 'todo:#1,forge:7@9'), true);

  const boundary = event(9, 'todo/write', {
    todos: [],
    forge: true,
    forgeEvent: {type: 'forge/task-boundary', data: {projectId: 'proj', taskId: null, activationId: null, revision: 2}},
  });
  const closed = sessionOf([forgeMemo, boundary]);
  assert.equal(isSupersededMemo(closed, forgeMemo), true);
  assert.equal(protectedSource(closed, forgeMemo.seq), null);

  const todoMemo = memo(2, 'todo:#1:batch-9');
  const todoClosed = sessionOf([todoMemo, event(3, 'turn/start', {turn: 2})]);
  assert.equal(isSupersededMemo(todoClosed, todoMemo), true);
  assert.equal(protectedSource(todoClosed, todoMemo.seq), null);
});

test('historical retired placeholders remain compactable and do not revive a memo binding', () => {
  for (const kind of ['memo-recall-retired', 'forge-context-retired', 'forge-task-context-retired']) {
    const marker = event(2, 'user/message', {id: `retired-${kind}`, source: {kind}, content: text('·')});
    const session = sessionOf([marker]);
    assert.equal(protectedSource(session, marker.seq), null, `${kind} must stay compactable`);
    assert.equal(
      reasonsAt(computeProtection(session, protectionSnapshot()), marker.seq).includes('memo-snapshot'),
      false,
      `${kind} must not classify as a live memo snapshot`,
    );
    assert.deepEqual(readContextSnapshot(session).memo, {state: 'absent'});
  }
});

test('T1 and T2 preparation skips PROTECTED_RANGE only after the user memo is superseded', async () => {
  const memoEvent = memo(2, 'user:u1');
  const firstUser = event(1, 'user/message', {
    id: 'u1',
    source: {kind: 'user'},
    content: text('user constraint '.repeat(600)),
  });
  const assistant = event(3, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      source: {kind: 'model', provider: 'fixture', model: 'offline'},
      content: text('analysis '.repeat(600)),
    },
    stream: [],
    usage: {},
  });
  const open = sessionOf([firstUser, memoEvent, assistant]);
  const count = (content) => JSON.stringify(content).length;
  await assert.rejects(
    prepare(open, {operationId: 'protected-T1', tier: 'T1', seqs: [1, 2, 3], count}),
    {code: 'PROTECTED_RANGE'},
  );

  const moved = sessionOf([firstUser, memoEvent, assistant, user(4, 'u2')]);
  assert.equal(protectedSource(moved, memoEvent.seq), null);
  for (const tier of ['T1', 'T2']) {
    const prepared = await prepare(moved, {operationId: `open-${tier}`, tier, seqs: [1, 2, 3], count});
    assert.deepEqual(prepared.request.candidate.sourceSeqs, [1, 2, 3]);
    assert.ok(prepared.request.summaryText.length > 0);
  }
});
