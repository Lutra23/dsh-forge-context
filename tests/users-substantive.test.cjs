'use strict';
/**
 * Rule v2 for `isSubstantiveText`: a short message is a nudge ONLY when it
 * proves itself pure consent/acknowledgement.
 *
 * Run: node --test tests/users-substantive.test.cjs
 *
 * Every case below is a REAL message from this install's own logs (audited
 * 2026-10-20: 2,169 messages, 642 classified nudge by the old length rule, over
 * half of the unique ones real directives). The old `length >= 8` rule was
 * calibrated for English — "continue" is 8 chars — and silently deleted Chinese
 * instructions, which are routinely 6-7 chars (「开启心流模式」「写日记记录所学」
 * 「都删掉吧」). These tests pin the INVERTED direction, not current behavior:
 * an unrecognized short message is substantive, never a nudge, because a false
 * positive costs one summary line while a false negative deletes the user's
 * words forever.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let mod = null;
async function load() {
  if (mod !== null) return mod;
  mod = await import(pathToFileURL(path.resolve(__dirname, '..', 'dist', 'history', 'users.js')).href);
  return mod;
}

const NUDGE = [
  // bare continuation / acknowledgement
  '继续', '继续吧', '继续啊', '好的', '好', '嗯', 'ok', 'okay', '可以', '做吧', '过吧',
  // consent with pronoun, verb and particle — the family the first v2 draft
  // missed (measured: 你做吧 x8, 那你去做吧 x5, 你改吧 x4 in the corpus)
  '你做吧', '那你做吧', '那你去做吧', '你改吧', '行，你做吧', '可以你做吧', '可以，你做吧', '可以，你过吧',
  // pure delegation
  '按你说的做吧', '听你的', '你自己决定吧', '那你继续来做吧', '你继续做吧', '你继续干吧', '好你继续吧',
  // greetings without content
  '你好', '你好啊',
  // no words at all
  '？', '.', '。。。', '  ', '',
];

const SUBSTANTIVE = [
  // state reports — transient, but their effect belongs in decisions, and the
  // drop must be a choice, not a silent default (「已经重启了」x31 in corpus)
  '已经重启了', '重启过了', '我已经替换过了', '成功了', '这次可行了！！', '好了我重启了', '我已经重启啦',
  // short real instructions the old rule deleted
  '开启心流', '开启心流模式', '写日记记录所学', '跑一下注册机', '把这个启动起来', '先做第一步吧',
  '你继续压缩吧', '你压一下试试', '好，重启', '都删掉吧', '全删', '继续cc01吧', '开始GF03吧', '再测一次',
  // a two-char imperative without a particle must NOT be swallowed by the
  // consent pattern (suffix is required there precisely for this)
  '你写', '你删',
  // standing decisions — the rare class the whole mechanism exists for
  '剪好的就留着吧', '都用中文回复',
  // chatter is substantive by the safe direction; drop it explicitly with a
  // one-word reason when it gets compacted
  '滴滴', '小肥鱼喜欢谁', '听不懂你在说啥',
  // choice answers carry decisions
  'A', 'B', '1',
  // ≥ MIN chars: substantive outright, unchanged from v1
  '把这些问题都解决一下吧',
];

test('v2 inversion: consent proves itself, everything else is substantive', async () => {
  const { isSubstantiveText } = await load();
  for (const text of NUDGE) {
    assert.equal(isSubstantiveText(text), false, `expected nudge: ${JSON.stringify(text)}`);
  }
  for (const text of SUBSTANTIVE) {
    assert.equal(isSubstantiveText(text), true, `expected substantive: ${JSON.stringify(text)}`);
  }
});

test('whitespace and punctuation-only never count as content', async () => {
  const { isSubstantiveText } = await load();
  assert.equal(isSubstantiveText('   \n\t '), false);
  assert.equal(isSubstantiveText('！？。..'), false);
});

test('attachments alone would still be substantive (caller-side rule unchanged)', async () => {
  // The attachments check lives in skeletonOf, not isSubstantiveText; this test
  // documents the split so nobody "fixes" it by duplicating the check here.
  const { isSubstantiveText } = await load();
  assert.equal(isSubstantiveText(''), false);
});
