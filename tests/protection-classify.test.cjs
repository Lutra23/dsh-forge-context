/**
 * Tests for `classify` — the provenance gate that decides which surface nodes
 * may be compacted at all.
 *
 * Run: node --test tests/protection-classify.test.cjs
 *
 * Field context (2026-10-20): a user asked why compaction felt like it kept
 * re-offering the same small set of spans. Measured over 246 session logs
 * (13,416 user-role messages), 5,678 of them — 42.3% — were falling through to
 * `unknown-source` and were therefore protected FOREVER: `forge-task-context`,
 * `memo-recall-pulse`, `forge-progress`, `runtime-context`, `agent-instructions`
 * and a dozen more harness injections are all derived context, re-injected on
 * later turns, yet the classifier treated each as a foreign injection.
 *
 * The cases below pin both halves: the derived kinds are now compactable, and
 * genuinely foreign injections still are not.
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod = null;
async function load() {
  if (mod !== null) return mod;
  // Import the standalone artifact, never dist/index.js: the plugin entry
  // re-exports everything and pulls @deepseek-ai/* peers that only the host
  // provides (that masked a whole suite once — see tool-pairing-local.test.cjs).
  mod = await import(pathToFileURL(path.resolve(__dirname, '..', 'dist', 'state', 'protection.js')).href);
  return mod;
}

/** A user-role event carrying the given source.kind (or none). */
const userWith = (kind, extra = {}) => ({
  type: 'user/message',
  data: kind === undefined ? {} : { source: { kind, ...extra } },
});

test('system and developer messages are instruction', async () => {
  const { classify } = await load();
  assert.equal(classify({ type: 'system/message', data: {} }), 'instruction');
  assert.equal(classify({ type: 'developer/message', data: {} }), 'instruction');
});

test('non-user events are not classified at all', async () => {
  const { classify } = await load();
  assert.equal(classify({ type: 'assistant/message', data: {} }), null);
  assert.equal(classify({ type: 'tool/result', data: {} }), null);
});

test('a real user message is left to the latest-input rule', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith('user')), null);
});

test('memo-recall is protected; retired is the one withdrawal that allows compaction', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith('memo-recall')), 'memo-snapshot');
  assert.equal(classify(userWith('memo-recall-retired')), null);
  assert.equal(classify(userWith('forge-context-retired')), null);
});

test('REGRESSION: a compact-checkpoint is compactable even with an unknown compactionId', async () => {
  // The old rule released a checkpoint only when the idempotence ledger still
  // carried a `summaryBlock` row for its compactionId. Any checkpoint outside
  // that set — 11.5% of user-role nodes by measurement — was locked as
  // unknown-source with no path back.
  const { classify } = await load();
  assert.equal(classify(userWith('compact-checkpoint')), null);
  assert.equal(classify(userWith('compact-checkpoint', { compactionId: 'never-seen-in-ledger' })), null);
});

test('REGRESSION: the 13 measured derived injections are compactable', async () => {
  const { classify } = await load();
  const derived = [
    'runtime-context',
    'time-context',
    'model-selection',
    'memo-recall-pulse',
    'forge-progress',
    'forge-task-context',
    'forge-context-notice',
    'forge-context-auto',
    'forge-context-request',
    'tool-jobs',
    'subagent-settled',
    'agent-message',
    'plugin',
  ];
  for (const kind of derived) {
    assert.equal(classify(userWith(kind)), null, `${kind} should be compactable, not locked`);
  }
});

test('REGRESSION: harness prose is protected but labelled instruction, not unknown-source', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith('agent-instructions')), 'instruction');
  assert.equal(classify(userWith('skill-catalog')), 'instruction');
});

test('model and tool sourced user nodes are ordinary', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith('model')), null);
  assert.equal(classify(userWith('tool')), null);
});

test('a genuinely foreign injection is still protected', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith('some-unrecognised-plugin')), 'unknown-source');
  assert.equal(classify(userWith('user-approval')), 'unknown-source');
});

test('a user message with no source at all is treated as foreign', async () => {
  const { classify } = await load();
  assert.equal(classify(userWith(undefined)), 'unknown-source');
});

test('a non-record payload does not throw', async () => {
  const { classify } = await load();
  assert.equal(classify({ type: 'user/message', data: 'not-an-object' }), null);
  assert.equal(classify({ type: 'user/message', data: null }), null);
});

test('the derived set is reachable through the ordinary path, not shadowed by an earlier return', async () => {
  // Guards the dead-branch bug this file exists because of: `compact-checkpoint`
  // used to sit in the ordinary set while an earlier `if` returned before that
  // set was ever consulted, so the allowance was unreachable code.
  const { classify } = await load();
  for (const kind of ['model', 'tool', 'runtime-context', 'forge-task-context']) {
    const verdict = classify(userWith(kind));
    assert.equal(verdict, null, `${kind} must not be shadowed by an earlier branch`);
  }
});
