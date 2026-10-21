/**
 * Tests for the local pairing fold, run against the BUILT dist — not the TS
 * source. Rationale: dist/compaction/tool-pairing-local.js is the artifact the
 * plugin ships, so testing the source would only prove the source is
 * self-consistent (2026-10-19 lesson: a green suite on the wrong artifact
 * proves nothing).
 *
 * Run: node --test tests/tool-pairing-local.test.cjs
 *
 * Field context (2026-10-20): a user reported compaction "has never once
 * succeeded". The kernel guards fold the whole surface through a cache that
 * assumes append-only growth; a replaced/reordered surface makes them throw or —
 * silently — answer the opposite boolean, and one old defect vetoed every
 * candidate forever. The cases below pin down both halves of the fix: reorders
 * are folded correctly, and a PREFIX defect is clamped instead of aborting.
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod = null;
async function loadFold() {
  if (mod !== null) return mod;
  // Import the STANDALONE artifact directly — never the plugin entry. The entry
  // re-exports the whole plugin and pulls @deepseek-ai/* peers that only the
  // host provides, so touching it in a repo-local test throws
  // ERR_MODULE_NOT_FOUND before any assertion runs (measured 2026-10-20: that
  // masked all 12 cases). tsup mirrors the source layout under dist/compaction/.
  mod = await import(
    pathToFileURL(path.resolve(__dirname, '..', 'dist', 'compaction', 'tool-pairing-local.js')).href
  );
  return mod;
}

/** Fake session: eventAt returns events by seq. */
function sessionOf(events) {
  const bySeq = new Map(Object.entries(events).map(([k, v]) => [Number(k), v]));
  return { eventAt: (seq) => bySeq.get(seq) };
}
const call = (seq, n = 1) => ({
  seq,
  type: 'assistant/message',
  data: { message: { content: Array.from({ length: n }, () => ({ type: 'tool-call' })) } },
});
const result = (seq) => ({ seq, type: 'tool/result' });
const user = (seq) => ({ seq, type: 'user/message' });

test('eventDelta matches the kernel rule', async () => {
  const { eventDelta } = await loadFold();
  assert.equal(eventDelta(call(1)), 1);
  assert.equal(eventDelta(call(1, 3)), 3);
  assert.equal(eventDelta(result(2)), -1);
  assert.equal(eventDelta(user(3)), 0);
  assert.equal(eventDelta({ seq: 4, type: 'assistant/message' }), 0);
  assert.equal(eventDelta({ seq: 5, type: 'assistant/message', data: { message: {} } }), 0);
});

test('balanced exchange: both cuts clean', async () => {
  const { pairingForRange } = await loadFold();
  const s = sessionOf({ 10: call(10), 11: result(11) });
  const v = pairingForRange(s, [10, 11], [10, 11]);
  assert.equal(v.fault, undefined);
  assert.equal(v.before, true);
  assert.equal(v.after, true);
  assert.equal(v.openInsideRange, 0);
});

test('range that ends mid-exchange is refused', async () => {
  const { pairingForRange } = await loadFold();
  const s = sessionOf({ 10: call(10), 11: result(11), 12: call(12) });
  const v = pairingForRange(s, [10, 11, 12], [10, 11, 12]);
  assert.equal(v.fault, undefined);
  assert.equal(v.after, false);
  assert.equal(v.openInsideRange, 1);
});

test('an open call crossing the leading cut is refused, not called a fault', async () => {
  const { pairingForRange } = await loadFold();
  // Call at 10 is still open when the range starts at 11: shadowing [11,12]
  // would orphan that call. Normal refusal, not a corrupt surface.
  const s = sessionOf({ 10: call(10), 11: result(11), 12: result(12) });
  const v = pairingForRange(s, [10, 11, 12], [11, 12]);
  assert.equal(v.fault, undefined);
  assert.equal(v.before, false);
});

test('missing event INSIDE the range is a fault with the seq', async () => {
  const { pairingForRange, describeFault } = await loadFold();
  const s = sessionOf({ 10: call(10) });
  const v = pairingForRange(s, [10, 99], [10, 99]);
  assert.equal(v.fault?.kind, 'missing-event');
  assert.equal(v.fault?.seq, 99);
  assert.match(describeFault(v.fault), /seq 99 has no session event/);
});

test('event whose own seq disagrees is a fault', async () => {
  const { pairingForRange, describeFault } = await loadFold();
  const s = sessionOf({ 10: call(10), 20: call(21) });
  const v = pairingForRange(s, [10, 20], [10, 20]);
  assert.equal(v.fault?.kind, 'missing-event');
  assert.match(describeFault(v.fault), /resolves to an event whose seq is 21/);
});

test('range whose head is not on the surface is reported, not mis-folded', async () => {
  const { pairingForRange } = await loadFold();
  const s = sessionOf({ 10: call(10), 11: result(11) });
  const v = pairingForRange(s, [10, 11], [99, 11]);
  assert.equal(v.fault?.kind, 'missing-event');
  assert.equal(v.fault?.seq, 99);
});

test('FIELD CASE: reordered surface no longer poisons an unrelated range', async () => {
  const { pairingForRange } = await loadFold();
  // The exact shape the diagnostic report observed: a newer synthetic user node
  // (118) sits FIRST, ahead of older exchanges.
  const nodes = [118, 26, 28, 30, 33];
  const s = sessionOf({ 118: user(118), 26: call(26), 28: result(28), 30: call(30), 33: result(33) });
  const v = pairingForRange(s, nodes, [30, 33]);
  assert.equal(v.fault, undefined);
  assert.equal(v.before, true);
  assert.equal(v.after, true);
});

test('FIELD CASE 2: a defect elsewhere on the surface does not veto this range', async () => {
  const { pairingForRange } = await loadFold();
  const nodes = [10, 11, 39];
  const s = sessionOf({ 10: call(10), 11: result(11), 39: result(39) });
  const v = pairingForRange(s, nodes, [10, 11]);
  assert.equal(v.fault, undefined);
  assert.equal(v.after, true);
});

test('THE FIX: an old orphan ABOVE the range is clamped, not fatal', async () => {
  const { pairingForRange } = await loadFold();
  // 39 is an orphan result sitting above the range. The kernel guard folds into
  // it and throws, refusing every candidate in the session forever.
  const nodes = [39, 10, 11];
  const s = sessionOf({ 39: result(39), 10: call(10), 11: result(11) });
  const v = pairingForRange(s, nodes, [10, 11]);
  assert.equal(v.fault, undefined, 'prefix defect must not become a range fault');
  assert.equal(v.before, true);
  assert.equal(v.after, true);
  assert.equal(v.prefixFault?.kind, 'orphan-result', 'but it must still be reported');
  assert.equal(v.prefixFault?.seq, 39);
});

test('prefix defect is clamped so the count does not stay negative', async () => {
  const { pairingForRange } = await loadFold();
  // Two orphans above the range: without clamping the count would be -2 and the
  // leading cut could never read balanced again.
  const nodes = [38, 39, 10, 11];
  const s = sessionOf({ 38: result(38), 39: result(39), 10: call(10), 11: result(11) });
  const v = pairingForRange(s, nodes, [10, 11]);
  assert.equal(v.fault, undefined);
  assert.equal(v.before, true);
  assert.equal(v.after, true);
});

test('empty range is trivially balanced', async () => {
  const { pairingForRange } = await loadFold();
  const v = pairingForRange(sessionOf({}), [], []);
  assert.equal(v.before, true);
  assert.equal(v.after, true);
  assert.equal(v.fault, undefined);
});

test('multi-call assistant message is counted, not treated as one', async () => {
  const { pairingForRange } = await loadFold();
  const nodes = [10, 11, 12, 13];
  const s = sessionOf({ 10: call(10, 3), 11: result(11), 12: result(12), 13: result(13) });
  const v = pairingForRange(s, nodes, nodes);
  assert.equal(v.fault, undefined);
  assert.equal(v.after, true);
});

test('three calls but only two results leaves one open', async () => {
  const { pairingForRange } = await loadFold();
  const nodes = [10, 11, 12];
  const s = sessionOf({ 10: call(10, 3), 11: result(11), 12: result(12) });
  const v = pairingForRange(s, nodes, nodes);
  assert.equal(v.openInsideRange, 1);
  assert.equal(v.after, false);
});

test('a result-heavy range trips the orphan fault at the exact culprit', async () => {
  const { pairingForRange } = await loadFold();
  const nodes = [10, 11, 12, 13];
  const s = sessionOf({ 10: call(10), 11: result(11), 12: result(12), 13: result(13) });
  const v = pairingForRange(s, nodes, nodes);
  assert.equal(v.fault?.kind, 'orphan-result');
  assert.equal(v.fault?.seq, 12, 'must name the FIRST offender, not the last');
});
