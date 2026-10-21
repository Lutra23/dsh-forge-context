'use strict';
/**
 * #13 mechanical drafts for pure stale-output spans.
 *
 * Run: node --test tests/mechanical-draft.test.cjs
 *
 * The point of a mechanical summary is that it costs nothing to write and
 * nothing to trust: it states span FACTS (range, counts, size), extracts file
 * paths mechanically, and adds no constraints. These tests pin (a) eligibility
 * is decided on the underlying facts, never the derived classification label;
 * (b) the draft carries no requirements — inherited constraints merge in the
 * commit path, not here; (c) the draft passes the real reviewSummary gate, so
 * the mechanical path can never bypass review.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod = null, summaryMod = null;
async function load() {
  if (mod !== null) return {mod, summaryMod};
  mod = await import(pathToFileURL(path.resolve(__dirname, '..', 'dist', 'compaction', 'mechanical-draft.js')).href);
  summaryMod = await import(pathToFileURL(path.resolve(__dirname, '..', 'dist', 'summary.js')).href);
  return {mod, summaryMod};
}

test('eligibility is the facts, not the label', async () => {
  const {mod} = await load();
  assert.equal(mod.mechanicalDraftEligible([], 0), true);
  assert.equal(mod.mechanicalDraftEligible([51], 0), false, 'a substantive user message needs a semantic summary');
  assert.equal(mod.mechanicalDraftEligible([], 1), false, 'a task stage reference needs a semantic summary');
});

test('draft states span facts and adds no constraints', async () => {
  const {mod} = await load();
  const blocks = [
    {kind: 'tool-result', text: 'wrote C:\\Users\\a\\work\\src\\index.ts ok'},
    {kind: 'tool-result', text: 'read C:\\Users\\a\\work\\src\\index.ts again /tmp/other.json'},
    {kind: 'user/message', text: 'noise that is not eligible anyway'},
  ];
  const draft = mod.buildMechanicalDraft([10, 11, 12], blocks, 12345);
  assert.ok(draft.summary.includes('seq 10-12'), draft.summary);
  assert.ok(draft.summary.includes('12 个节点'.replace('12 个节点', '3 个节点')), 'node count stated');
  assert.ok(draft.summary.includes('12345'), 'token estimate stated');
  assert.equal(draft.requirements, undefined, 'mechanical drafts never carry requirements');
  assert.ok(draft.files.includes('C:\\Users\\a\\work\\src\\index.ts'));
  assert.equal(draft.files.filter(f => f.endsWith('index.ts')).length, 1, 'paths deduped');
});

test('unsorted seqs still render an ascending range', async () => {
  const {mod} = await load();
  const draft = mod.buildMechanicalDraft([2890, 960, 2850], [{kind: 'tool-result', text: 'x'}], 5);
  assert.ok(draft.summary.includes('seq 960-2890'), draft.summary);
});

test('files are capped at 12', async () => {
  const {mod} = await load();
  const blocks = Array.from({length: 20}, (_, i) => ({kind: 'tool-result', text: `path /tmp/f${i}.txt done`}));
  const draft = mod.buildMechanicalDraft([1, 2], blocks, 100);
  assert.equal(draft.files.length, 12);
});

test('the mechanical draft passes the real review gate', async () => {
  const {mod, summaryMod} = await load();
  const blocks = [{kind: 'tool-result', text: 'old output /tmp/a.log'}];
  const draft = mod.buildMechanicalDraft([7, 8], blocks, 42);
  const review = summaryMod.reviewSummary(draft, {
    sourceSeqs: [7, 8],
    sourceHash: 'cafebabe',
    sourceRefs: [],
    parentBlockIds: [],
    hostTaskRefs: [],
    spanContainsUserInput: false,
  });
  assert.deepEqual(review.refusals ?? [], [], JSON.stringify(review.refusals));
});

test('MECHANICAL_DRAFT_PROVIDER marks the receipt author', async () => {
  const {mod} = await load();
  assert.equal(typeof mod.MECHANICAL_DRAFT_PROVIDER, 'string');
  assert.ok(mod.MECHANICAL_DRAFT_PROVIDER.startsWith('mechanical'));
});
