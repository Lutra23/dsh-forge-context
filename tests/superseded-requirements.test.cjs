'use strict';
/**
 * 0.0.8 supersededRequirements: the explicit retirement channel for inherited
 * requirements (twin of droppedReasons). What these tests pin:
 *   - filterSuperseded removes exactly the inherited entries whose sourceRefs
 *     hit the declared set; empty set returns the input as-is.
 *   - reviewSummary accepts values drawn from inheritedUserSeqs, refuses
 *     out-of-set integers (no pointing at the current span or made-up seqs),
 *     and refuses any declaration when nothing was inherited.
 *
 * Run: node --test tests/superseded-requirements.test.cjs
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
  inheritedUserSeqs: [2742, 3075], // 上级块验证过的 user seq（R3-1 锚点）
  inheritedOpenIssues: ['旧问题A', '保留问题B'],
};

const REQ = (seq, text) => ({ origin: 'user', text, sourceRefs: [seq] });

function draftOf(extra) {
  return { summary: '遮蔽 3 个节点；继承需求按声明淘汰。', requirements: [], ...extra };
}

function refusedAt(review, field) {
  return (review.refusals ?? []).some(r => r.field === field);
}

test('filterSuperseded removes exactly the declared entries', async () => {
  const { filterSuperseded } = await load();
  const inherited = [REQ(2742, '旧需求A'), REQ(3075, '保留的需求B'), REQ(3224, '另一条保留')];
  const out = filterSuperseded(inherited, new Set([2742]));
  assert.equal(out.length, 2);
  assert.ok(out.every(r => r.text !== '旧需求A'));
  // 空集合：原样返回（同一引用，零拷贝短路）
  const same = filterSuperseded(inherited, new Set());
  assert.equal(same, inherited);
});

test('reviewSummary accepts supersededRequirements drawn from inheritedUserSeqs', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary(draftOf({
    droppedUserSeqs: [11], droppedReasons: [{ seq: 11, reason: '闲聊' }],
    supersededRequirements: [2742],
  }), CONTEXT);
  assert.equal(refusedAt(review, 'supersededRequirements'), false, JSON.stringify(review.refusals));
});

test('out-of-set integers are refused, including current-span seqs', async () => {
  const { reviewSummary } = await load();
  const outOfSet = reviewSummary(draftOf({ supersededRequirements: [9999] }), CONTEXT);
  assert.ok(refusedAt(outOfSet, 'supersededRequirements'));
  // 当前 span 的 seq（11）不在继承集合里——淘汰是跨代操作，指认锚点是上级账本
  const currentSpan = reviewSummary(draftOf({ supersededRequirements: [11] }), CONTEXT);
  assert.ok(refusedAt(currentSpan, 'supersededRequirements'), 'current-span seq must be refused');
  // 非整数同样拒绝
  const notInt = reviewSummary(draftOf({ supersededRequirements: ['2742'] }), CONTEXT);
  assert.ok(refusedAt(notInt, 'supersededRequirements'));
});

test('any declaration is refused when nothing was inherited', async () => {
  const { reviewSummary } = await load();
  const bare = { ...CONTEXT, inheritedUserSeqs: [] };
  const review = reviewSummary(draftOf({ supersededRequirements: [2742] }), bare);
  assert.ok(refusedAt(review, 'supersededRequirements'), 'no inheritance means nothing to retire');
});

test('filterSupersededOpenIssues removes exactly the declared inherited issues', async () => {
  const { filterSupersededOpenIssues } = await load();
  const inherited = ['旧问题A', '保留问题B', '旧问题A'];
  const out = filterSupersededOpenIssues(inherited, new Set(['旧问题A']));
  assert.deepEqual(out, ['保留问题B']);
  const same = filterSupersededOpenIssues(inherited, new Set());
  assert.equal(same, inherited);
});

test('reviewSummary verifies supersededOpenIssues against inherited issues', async () => {
  const { reviewSummary } = await load();
  const ok = reviewSummary(draftOf({ supersededOpenIssues: ['旧问题A'] }), CONTEXT);
  assert.equal(refusedAt(ok, 'supersededOpenIssues'), false, JSON.stringify(ok.refusals));
  const unknown = reviewSummary(draftOf({ supersededOpenIssues: ['不存在'] }), CONTEXT);
  assert.ok(refusedAt(unknown, 'supersededOpenIssues'), 'unknown strings must be refused');
  const blank = reviewSummary(draftOf({ supersededOpenIssues: ['  '] }), CONTEXT);
  assert.ok(refusedAt(blank, 'supersededOpenIssues'), 'blank strings must be refused');
  const bare = { ...CONTEXT, inheritedOpenIssues: [] };
  const noInheritance = reviewSummary(draftOf({ supersededOpenIssues: ['旧问题A'] }), bare);
  assert.ok(refusedAt(noInheritance, 'supersededOpenIssues'), 'no inheritance means nothing to retire');
});
