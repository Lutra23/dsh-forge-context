'use strict';
/**
 * #14 hex64 dead-token mechanical cleaning.
 *
 * Run: node --test tests/hex64-liveness.test.cjs
 *
 * A hex64 hard token is a content hash. Once the file it described is gone or
 * has changed, the hash can never be verified again — but it still rides in
 * every summary block verbatim. The fix filters at extraction: a hex64 stays
 * only when some existing file's CURRENT sha256 matches it. The serializer
 * contract is untouched (verify-dist still pins it); the probe is OPTIONAL —
 * undefined means no filtering, so the pure function's behavior is unchanged
 * for every other caller.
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

const LIVE_HASH = 'a'.repeat(64);
const DEAD_HASH = 'b'.repeat(64);
const SPAN_TEXT = `replaced study/alex.md hex64 ${LIVE_HASH} ok; stale snapshot ${DEAD_HASH} gone; path C:\\Users\\alex\\work\\src\\main.ts and CONST_LIVE_MARKER v1.2.3`;

function contextOf(extra) {
  return {
    sourceSeqs: [7, 8],
    sourceHash: 'feedface',
    sourceRefs: [],
    parentBlockIds: [],
    hostTaskRefs: [],
    spanContainsUserInput: false,
    nodeTexts: new Map([[7, SPAN_TEXT], [8, 'tool output']]),
    shadowedRanges: [[7, 8]],
    ...extra,
  };
}

function labelsOf(review) {
  return review.block.hardTokens.map(e => `${e.label}:${e.value}`);
}

test('undefined probe keeps every hex64 (pure behavior unchanged)', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({}));
  const hex = review.block.hardTokens.filter(e => e.label === 'hex64');
  assert.equal(hex.length, 2, JSON.stringify(labelsOf(review)));
});

test('live set drops dead hex64, keeps path/version/constant untouched', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({
    hex64Liveness: new Set([LIVE_HASH]),
  }));
  const values = labelsOf(review);
  assert.ok(values.some(v => v === `hex64:${LIVE_HASH}`), values.join(' | '));
  assert.ok(!values.some(v => v === `hex64:${DEAD_HASH}`), values.join(' | '));
  assert.ok(values.some(v => v.startsWith('path:')), 'path tokens unaffected');
  assert.ok(values.some(v => v.startsWith('version:')), 'version tokens unaffected');
  assert.ok(values.some(v => v.startsWith('constant:')), 'constant tokens unaffected');
});

test('empty set means nothing is alive — all hex64 dropped', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({
    hex64Liveness: new Set(),
  }));
  assert.equal(review.block.hardTokens.filter(e => e.label === 'hex64').length, 0);
});

test('diskPath normalizes MSYS drive form and resolves relatives against root', async () => {
  const { diskPath } = await load();
  assert.equal(diskPath('/c/Users/a/work/x.ts'), 'C:/Users/a/work/x.ts');
  assert.equal(diskPath('/d/data/config.yml'), 'D:/data/config.yml');
  assert.equal(diskPath('C:\\Users\\a\\x.ts'), 'C:\\Users\\a\\x.ts');
  assert.equal(diskPath('src/lib/util.ts', 'C:/proj'), 'C:/proj/src/lib/util.ts');
  assert.equal(diskPath('src/lib/util.ts'), null, 'relative without root is unverifiable');
  assert.equal(diskPath('/tmp/dump.txt'), '/tmp/dump.txt');
});

// ---------------------------------------------------------------------------
// 0.0.8 path liveness: the twin probe for path tokens. Same contract as
// hex64 — undefined means "do not filter", provided means "a path outside the
// set is a dead reference and must not ride along as a hard token". The probe
// itself (diskPath + statSync, three-state) lives in tools.ts; what these tests
// pin is the pure-function side: filtering is per-label and version/constant
// are never touched.
// ---------------------------------------------------------------------------

const LIVE_PATH = 'C:\\Users\\alex\\work\\src\\main.ts';

test('path probe is optional: undefined keeps every path token', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({}));
  const paths = review.block.hardTokens.filter(e => e.label === 'path').map(e => e.value);
  assert.ok(paths.includes(LIVE_PATH), JSON.stringify(labelsOf(review)));
});

test('live path set keeps the live one and drops the dead one', async () => {
  const { reviewSummary } = await load();
  const kept = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({ pathLiveness: new Set([LIVE_PATH]) }));
  const paths = kept.block.hardTokens.filter(e => e.label === 'path').map(e => e.value);
  assert.deepEqual(paths, [LIVE_PATH], JSON.stringify(labelsOf(kept)));
  // 探针只作用于 path：version/constant 不受影响（对称于 hex64 探针的既有断言）
  assert.ok(kept.block.hardTokens.some(e => e.label === 'constant'), JSON.stringify(labelsOf(kept)));
  assert.ok(kept.block.hardTokens.some(e => e.label === 'version'), JSON.stringify(labelsOf(kept)));

  const dropped = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({ pathLiveness: new Set() }));
  assert.equal(dropped.block.hardTokens.filter(e => e.label === 'path').length, 0, JSON.stringify(labelsOf(dropped)));
});

test('both probes coexist: hex64 and path are filtered independently', async () => {
  const { reviewSummary } = await load();
  const review = reviewSummary({ summary: '遮蔽两节点。' }, contextOf({
    hex64Liveness: new Set([LIVE_HASH]),
    pathLiveness: new Set(), // 全部 path 判死
  }));
  const labels = review.block.hardTokens.map(e => e.label);
  assert.equal(labels.filter(l => l === 'hex64').length, 1, 'only the live hash survives');
  assert.equal(labels.filter(l => l === 'path').length, 0, 'all paths dead');
  assert.ok(labels.includes('constant') && labels.includes('version'), 'non-probed labels untouched');
});
