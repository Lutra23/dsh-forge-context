'use strict';
/**
 * The droppedReasons gate: dropping a substantive user message is a declared,
 * justified act — never silent, never free.
 *
 * Run: node --test tests/dropped-reasons.test.cjs
 *
 * Corpus context (2026-10-20): most user messages are transient state or
 * chatter. C-calibration keeps the inverted substantive rule but makes the
 * escape hatch a one-word choice (DROPPED_REASON_PRESETS); free text >=2 chars
 * is equally valid. What these tests pin: a drop without a reason is REFUSED,
 * a one-word preset passes, a 1-char reason is refused, and a reason for a seq
 * that was not dropped is refused (reasons serve drops, nothing else).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod = null;
async function load() {
  if (mod !== null) return mod;
  mod = await import(pathToFileURL(path.resolve(__dirname, '..', 'dist', 'summary.js')).href);
  return mod;
}

const CONTEXT = {
  sourceSeqs: [10, 11, 12],
  sourceHash: 'deadbeef',
  sourceRefs: [],
  parentBlockIds: [],
  hostTaskRefs: [],
  spanContainsUserInput: true,
  userInputSeqs: [11],
  substantiveUserSeqs: [11],
};

function draftOf(extra) {
  return { summary: '遮蔽 3 个节点；用户消息按 dropped 处理。', requirements: [], ...extra };
}

function refusedAt(review, field) {
  return (review.refusals ?? []).some(r => r.field === field);
}

test('drop without a reason is refused', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary(draftOf({ droppedUserSeqs: [11] }), CONTEXT);
  assert.ok(refusedAt(review, 'droppedReasons'), JSON.stringify(review.refusals));
});

test('a one-word preset reason passes the gate', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary(draftOf({
    droppedUserSeqs: [11],
    droppedReasons: [{ seq: 11, reason: '状态汇报' }],
  }), CONTEXT);
  assert.equal(refusedAt(review, 'droppedReasons'), false, JSON.stringify(review.refusals));
});

test('free text >=2 chars is equally valid; 1 char is not', async () => {
  const { reviewSummary } = await load();
  const ok = reviewSummary(draftOf({
    droppedUserSeqs: [11],
    droppedReasons: [{ seq: 11, reason: '闲聊两句' }],
  }), CONTEXT);
  assert.equal(refusedAt(ok, 'droppedReasons'), false);

  const bad = reviewSummary(draftOf({
    droppedUserSeqs: [11],
    droppedReasons: [{ seq: 11, reason: '哈' }],
  }), CONTEXT);
  assert.ok(refusedAt(bad, 'droppedReasons'));
});

test('a reason for a seq that was not dropped is refused', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary(draftOf({
    droppedUserSeqs: [11],
    droppedReasons: [{ seq: 11, reason: '闲聊' }, { seq: 12, reason: '闲聊' }],
  }), CONTEXT);
  assert.ok(refusedAt(review, 'droppedReasons'));
});

test('no drops at all → no droppedReasons demand', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary(draftOf({}), CONTEXT);
  assert.equal(refusedAt(review, 'droppedReasons'), false);
});

test('an empty summary body is refused', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '' }, CONTEXT);
  assert.ok(refusedAt(review, 'summary'), JSON.stringify(review.refusals));
});

test('presets are exported for receipts and hints', async () => {
  const m = await load();
  assert.ok(Array.isArray(m.DROPPED_REASON_PRESETS) && m.DROPPED_REASON_PRESETS.length >= 3);
});

// ---------------------------------------------------------------------------
// 0.0.7 ACK_ONLY_RE: pure-ack short messages (继续/好/嗯/ok…) are exempt from
// the form-filling duty. The drop DECISION still belongs to the model (not
// writing origin=user IS the drop); what the program fills in is only the
// reason. Exact full-string match only — no substrings, so 「好，按方案B」
// never matches and falls back to the normal gate.
// ---------------------------------------------------------------------------

test('ack-only message dropped without a reason is auto-filled, not refused', async () => {
  const { reviewSummary } = await load();
  const ctx = { ...CONTEXT, nodeTexts: new Map([[11, '继续']]) };
  const review = reviewSummary(draftOf({ droppedUserSeqs: [11] }), ctx);
  assert.equal(refusedAt(review, 'droppedReasons'), false, JSON.stringify(review.refusals));
  assert.ok((review.completedByHost ?? []).includes('droppedReasons'), 'completedByHost should record the auto-fill');
});

test('an explicit model reason still wins over the auto-fill', async () => {
  const { reviewSummary } = await load();
  const ctx = { ...CONTEXT, nodeTexts: new Map([[11, '好']]) };
  const review = reviewSummary(draftOf({
    droppedUserSeqs: [11],
    droppedReasons: [{ seq: 11, reason: '闲聊' }],
  }), ctx);
  assert.equal(refusedAt(review, 'droppedReasons'), false, JSON.stringify(review.refusals));
  assert.equal((review.completedByHost ?? []).includes('droppedReasons'), false, 'model wrote the reason itself');
});

test('a substantive-looking message never hits the ack whitelist', async () => {
  const { reviewSummary } = await load();
  const ctx = { ...CONTEXT, nodeTexts: new Map([[11, '好，按方案B执行后告诉我']]) };
  const review = reviewSummary(draftOf({ droppedUserSeqs: [11] }), ctx);
  assert.ok(refusedAt(review, 'droppedReasons'), 'long message must fall back to the normal gate');
});
