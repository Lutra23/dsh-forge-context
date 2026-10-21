/**
 * Contract test for `describeGainShortfall`: the budget it PROMISES must be the
 * budget the real gate ACCEPTS.
 *
 * Run: node --test tests/gain-shortfall.test.cjs
 *
 * Why a contract test instead of string matching: the old NO_GAIN message
 * ("the compaction would not reclaim enough to be worth it") was not wrong, it
 * was unusable — it carried no number, so the caller had to guess whether to
 * shorten the summary or abandon the span. Measured 2026-10-20: two candidates
 * were refused and both spans were fine; the summaries were simply longer than
 * the span could afford. A message that names a number is only useful if that
 * number is correct, so every case below feeds the claimed budget back into
 * `estimateGain` and requires the real gate to agree.
 */
'use strict';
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

/** approxTokens counts CJK as 1 and ASCII as ceil(len/4), so 4n chars == n tokens. */
const summaryOfTokens = (n) => 'a'.repeat(4 * n);

test('the promised summary budget is the one the gate accepts, for every span size', async () => {
  const { describeGainShortfall, estimateGain, MIN_GAIN_RATIO, MIN_GAIN_TOKENS } = await load();
  const spans = [1000, 1500, 5000, 20000, 50000, 100000];
  for (const span of spans) {
    // Just past the passing budget: this is the shape of a real refusal.
    const byAbsolute = span - MIN_GAIN_TOKENS - 1;
    const byRatio = Math.floor(span * (1 - MIN_GAIN_RATIO));
    const budget = Math.min(byAbsolute, byRatio);
    const failing = estimateGain(span, summaryOfTokens(budget + 1), 0);
    assert.equal(failing.passes, false, `span ${span}: setup must be a real refusal`);

    const message = describeGainShortfall(failing);
    const claimed = /≤(\d+) tokens/.exec(message);
    assert.ok(claimed !== null, `span ${span}: message must name a budget, got: ${message}`);
    const allowed = Number(claimed[1]);

    assert.equal(
      estimateGain(span, summaryOfTokens(allowed), 0).passes,
      true,
      `span ${span}: the message promised ${allowed} tokens but the gate rejects it`,
    );
    assert.equal(
      estimateGain(span, summaryOfTokens(allowed + 1), 0).passes,
      false,
      `span ${span}: ${allowed + 1} tokens must not pass either`,
    );
  }
});

test('the message names the numbers the caller needs to act', async () => {
  const { describeGainShortfall, estimateGain } = await load();
  // 4800 of 5000 reclaims only 200 — under the 256 floor, a genuine refusal.
  const gain = estimateGain(5000, summaryOfTokens(4800), 0);
  assert.equal(gain.passes, false);
  const message = describeGainShortfall(gain);
  assert.match(message, /摘要 4800 tokens/);
  assert.match(message, /span 5000 tokens/);
  assert.match(message, /净回收 200/);
  assert.match(message, /ratio 0\.04/);
  assert.match(message, /255|256/); // the absolute gate is named
});

test('a span too small to ever pass says so, and does not promise a budget', async () => {
  const { describeGainShortfall, estimateGain } = await load();
  // span 200: even a zero-token summary reclaims only 200, under the 256 floor.
  const gain = estimateGain(200, summaryOfTokens(50), 0);
  assert.equal(gain.passes, false);
  const message = describeGainShortfall(gain);
  assert.match(message, /换一个更大的 span/);
  assert.equal(/≤\d+ tokens/.test(message), false, 'must not promise an unreachable budget');
});

test('a prunable span still gets the numbers, not a different sentence', async () => {
  const { describeGainShortfall, estimateGain } = await load();
  const gain = estimateGain(3000, summaryOfTokens(2900), 1200);
  assert.equal(gain.prunableTokens, 1200);
  const message = describeGainShortfall(gain);
  assert.match(message, /摘要 2900 tokens/);
  assert.match(message, /≤\d+ tokens/);
});
