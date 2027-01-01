import test from 'node:test';
import assert from 'node:assert/strict';

const load = () => import('./dist/index.mjs');

test('diary parser tolerates missing, jitter, Chinese colons and boolean synonyms', async () => {
  const api = await load();
  assert.equal(api.parseDiaryVerdictSection('只有正文，没有尾块').diaryVerdict, undefined);
  assert.deepEqual(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: yes | kind: dev | reason: 修复了真实缺陷').diaryVerdict,
    { worthy: true, kind: 'dev', reason: '修复了真实缺陷' },
  );
  assert.deepEqual(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy：是 ｜ kind：life ｜ reason：陪家人完成体检').diaryVerdict,
    { worthy: true, kind: 'life', reason: '陪家人完成体检' },
  );
  assert.equal(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: false | kind: dev | reason: 纯机械重复').diaryVerdict.worthy,
    false,
  );
  assert.equal(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: 否 | kind: dev | reason: 没有新增量').diaryVerdict.worthy,
    false,
  );
  assert.equal(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: maybe | kind: dev | reason: 抖动').diaryVerdict,
    undefined,
  );
  assert.equal(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: yes | kind: work | reason: 非法类型').diaryVerdict,
    undefined,
  );
  assert.equal(
    api.parseDiaryVerdictSection('正文\n【日记检视】worthy: yes | kind: dev | reason:').diaryVerdict,
    undefined,
  );
});

test('diary nudge text is a system reminder carrying kind and reason', async () => {
  const api = await load();
  const text = api.formatDiaryNudgeText({ worthy: true, kind: 'life', reason: '真实生活增量' }, 'T2');
  assert.match(text, /^<system-reminder>\n/);
  assert.match(text, /<\/system-reminder>$/);
  assert.match(text, /T2/);
  assert.match(text, /kind: life/);
  assert.match(text, /真实生活增量/);
  assert.match(text, /原始上下文已为您暂留至本回合结束前/);
  assert.match(text, /不会中途抽换/);
  assert.match(text, /dailynote_read/);
  assert.match(text, /dailynote_write/);
  assert.match(text, /create 或 update/);
  assert.match(text, /目标库：溟月（life）/);
  assert.match(text, /确实没有新增量，可直接忽略本提醒/);
  const devText = api.formatDiaryNudgeText({ worthy: true, kind: 'dev', reason: '真实工程增量' }, 'T1');
  assert.match(devText, /目标库：溟月的开发（dev）/);
});

test('parseStageNoteOutput strips both tail blocks in either order without leakage', async () => {
  const api = await load();
  const body = '1. 落点：阶段已闭合。\n2. 改动与验证：单测通过。\n3. 保留决策：无。\n4. 剩余待办：无。';
  const first = `${body}\n【失败核销】\n#10 -> resolved:#20 后续绿测覆盖\n【日记检视】worthy: yes | kind: dev | reason: 修复闭环`;
  const parsedFirst = api.parseStageNoteOutput(first);
  assert.equal(parsedFirst.noteText, body);
  assert.deepEqual(parsedFirst.resolvedCandidates, [{ failedSeq: 10, resolvedBySeq: 20, reason: '后续绿测覆盖' }]);
  assert.deepEqual(parsedFirst.diaryVerdict, { worthy: true, kind: 'dev', reason: '修复闭环' });
  assert.doesNotMatch(parsedFirst.noteText, /失败核销|日记检视/);

  const second = `${body}\n【日记检视】worthy: no | kind: life | reason: 重复验证\n【失败核销】\n#11 -> unresolved 仍然失败`;
  const parsedSecond = api.parseStageNoteOutput(second);
  assert.equal(parsedSecond.noteText, body);
  assert.deepEqual(parsedSecond.resolvedCandidates, []);
  assert.deepEqual(parsedSecond.diaryVerdict, { worthy: false, kind: 'life', reason: '重复验证' });
  assert.doesNotMatch(parsedSecond.noteText, /失败核销|日记检视/);
});

test('T2 draft strips diary tail and returns body plus verdict', async () => {
  const api = await load();
  const runtime = {
    async *stream() {
      yield { type: 'text-delta', text: '高密度摘要正文。\n【日记检视】worthy: yes | kind: dev | reason: 真实工程增量' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const options = {
    enabled: true, provider: 'fixture', model: 'fixture', reasoningEffort: undefined,
    timeoutMs: 1000, maxOutputTokens: 128, maxInputChars: 4000,
  };
  const detail = await api.draftWithModelDetailed(runtime, options, { sessionId: 'diary-t2', text: 'input' });
  assert.equal(detail.text, '高密度摘要正文。');
  assert.deepEqual(detail.diaryVerdict, { worthy: true, kind: 'dev', reason: '真实工程增量' });
  const plain = await api.draftWithModelDetailed({
    async *stream() {
      yield { type: 'text-delta', text: '只有摘要正文。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, options, { sessionId: 'diary-t2', text: 'input' });
  assert.equal(plain.text, '只有摘要正文。');
  assert.equal(plain.diaryVerdict, undefined);
});

test('StageNoteService consumes both tail blocks and keeps the note body clean', async () => {
  const api = await load();
  const seen = [];
  const service = new api.StageNoteService({
    async *stream(options) {
      seen.push(options.system);
      yield { type: 'text-delta', text: '阶段正文。\n【日记检视】worthy: yes | kind: dev | reason: 双尾块共存\n【失败核销】\n#3 -> resolved:#8 绿测证明' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { enabled: true, timeoutMs: 1000, maxInputChars: 5000, maxOutputTokens: 128, maxNoteChars: 1600, diary: true });
  const result = await service.summarize({
    sessionId: 'stage-note', stageKey: 'stage-1', sourceHash: 'hash', route: { provider: 'fixture', model: 'fixture' },
    ledger: '#1 shell', transcript: 'user', pendingFailures: [{ seq: 3, callSeq: 2, verdict: 'failed', exitCode: 1, command: 'npm test', diagnostic: 'fail' }],
  });
  assert.equal(result.kind, 'model');
  assert.equal(result.text, '阶段正文。');
  assert.deepEqual(result.diaryVerdict, { worthy: true, kind: 'dev', reason: '双尾块共存' });
  assert.deepEqual(result.resolvedCandidates, [{ failedSeq: 3, resolvedBySeq: 8, reason: '绿测证明' }]);
  assert.doesNotMatch(result.text, /失败核销|日记检视/);
  assert.match(seen[0], /【日记检视】/);
});

test('StageNote 超预算时头尾裁剪输入而不是丢失语义笔记', async () => {
  const api = await load();
  let called = false;
  let captured = '';
  const service = new api.StageNoteService({
    async *stream(options) {
      called = true;
      captured = String(options.messages?.[0]?.content ?? '');
      yield { type: 'text-delta', text: '裁剪后的阶段正文。' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { enabled: true, timeoutMs: 1000, maxInputChars: 2000, maxOutputTokens: 128, maxNoteChars: 1600, diary: false });
  const result = await service.summarize({
    sessionId: 'stage-budget-trim', stageKey: 'stage-1', sourceHash: 'hash', route: { provider: 'fixture', model: 'fixture' },
    ledger: '#1 shell npm test failed',
    transcript: `开头关键结论\n${'中段证据。'.repeat(800)}\n结尾约束：禁止重启 App`,
  });
  assert.equal(result.kind, 'model');
  assert.equal(called, true);
  assert.ok(captured.length <= 2000, `composed ${captured.length} > 2000`);
  assert.match(captured, /开头关键结论/);
  assert.match(captured, /结尾约束：禁止重启 App/);
});

test('T1 reviewer 模型输入含证据转录、facts 理由与继承用户约束', async () => {
  const api = await load();
  let userContent = '';
  const reviewer = api.createStageReviewer({
    async *stream(options) {
      userContent = String(options.messages?.[0]?.content ?? '');
      yield { type: 'text-delta', text: 'Why 正文' };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  }, { enabled: true, timeoutMs: 1000, maxInputChars: 5000, maxOutputTokens: 128, maxNoteChars: 1600, diary: false },
  { provider: 'fixture', model: 'fixture' });
  const outcome = await reviewer.reviewDetailed(
    's', 'T1:0:1:3',
    {
      items: [
        { kind: 'user', seq: 1, text: '只改 a.ts' },
        { kind: 'file', seq: 2, project: 'p', path: 'b.ts', action: 'EditCode', node: 'n1', batch: 'b1', reason: '补齐证据', symbol: 'foo' },
        { kind: 'shell', seq: 3, callSeq: 2, command: 'npm test', exit: 1, output: 'TypeError: boom' },
      ],
      constraints: [{ seq: 9, text: '继承约束：禁止动 b.ts' }],
    },
    undefined,
    '#1 用户\n只改 a.ts\n#2 推理\n先查再改\n#3 调用\nforge_edit {"symbol":"foo"}',
  );
  assert.equal(outcome.review.note, 'Why 正文');
  assert.match(userContent, /先查再改/);
  assert.match(userContent, /继承约束：禁止动 b\.ts/);
  assert.match(userContent, /补齐证据/);
  assert.match(userContent, /"symbol":"foo"/);
  assert.match(userContent, /TypeError: boom/);
});

test('压后热上下文携带最近改动符号/节点/批次并去重', async () => {
  const api = await load();
  const block = api.buildRehydrateBlock({
    files: [
      { projectId: 'p', path: 'a.ts', symbol: 'foo', node: 'n1', batch: 'b1' },
      { projectId: 'p', path: 'a.ts', symbol: 'foo', node: 'n1', batch: 'b1' },
      { projectId: 'p', path: 'a.ts', symbol: 'bar', node: 'n2', batch: 'b2' },
    ],
  });
  assert.match(block, /\[p\] a\.ts \(#foo node=n1 batch=b1\)/);
  assert.match(block, /\[p\] a\.ts \(#bar node=n2 batch=b2\)/);
  assert.equal((block.match(/#foo node=n1 batch=b1/g) ?? []).length, 1);
});
