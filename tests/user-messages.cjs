'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {pathToFileURL} = require('node:url');

/**
 * User-message enumeration: the assertions that fail if "find the user's words"
 * goes back to being an archaeology expedition.
 *
 * Motivation, measured 2026-10-11: one summary cost a paging round trip first —
 * `candidates` listed seqs and no text, `blocks` lists `kind` but neither text
 * nor producer (plugin snapshots are user-ROLE too), and `search` only finds
 * words the caller already remembers. The fix is enumeration, so the assertions
 * below are about ENUMERATION being complete and honest:
 *
 *   * the criterion is `source.kind === 'user'` and nothing else;
 *   * no message ever disappears from a listing, however tight the budget;
 *   * what `candidates` hands the writer is exactly what the summary gate will
 *     demand, seq for seq;
 *   * the user's own words survive a compaction and stay readable afterwards.
 *
 * Reverting the feature leaves the older 64 assertions green — none of them
 * looked at a session's user messages as a set.
 */
module.exports = async function testUserMessages(t, {mod, ctx, seam, deps, loader, parent}) {
  const llm = await seam('dsh-llm');
  let n = 0;

  const mk = () => {
    const s = ctx.sessions.create('um-' + (++n), {meta: {cwd: __dirname, agentPreset: 'forge'}});
    s.append('turn/start', {turn: 1});
    s.append('step/start', {turn: 1, step: 1});
    s.append('system/message', {turn: 1, step: 1, message: llm.createSystemMessage('Offline user-message fixture')}, {surfaceOp: 'append'});
    return s;
  };
  const user = (s, text, kind = 'user') =>
    s.append('user/message', llm.createUserMessage({content: [{type: 'text', text}], source: {kind}}), {surfaceOp: 'append'}).seq;
  /** Long filler: a candidate needs real volume for the gain gate to pass. */
  const filler = (s, tag) => s.append('assistant/message', {
    turn: 1, step: 1,
    message: {...llm.createAssistantMessage({content: [{type: 'text', text: `Evidence ${tag} ${'historical text '.repeat(200)}`}]}),
      source: {kind: 'model', provider: 'test', model: 'offline'}},
    stream: [], usage: {inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheReadTokens: 0},
  }, {surfaceOp: 'append'}).seq;
  /**
   * The shape every span test needs: an OLD real user message inside the span,
   * the live user input after it (protected, so the run ends there), and a tail
   * the recent-tail guard owns.
   */
  const spanSession = () => {
    const s = mk();
    const inside = user(s, '第一条要求：压缩时必须保留用户原话，别改写我的约束。');
    for (let i = 0; i < 12; i++) filler(s, 'early' + i);
    const live = user(s, '继续');
    for (let i = 0; i < 9; i++) filler(s, 'tail' + i);
    return {s, inside, live};
  };

  await t.test('enumeration is source.kind==="user" only, newest first, and never needs a keyword', () => {
    const s = mk();
    const first = user(s, '先给一条真要求：所有结论都要有现场证据。');
    const memo = user(s, '此处的旧记忆快照已失效。', 'memo-recall-retired');
    const retired = user(s, '上下文整理已确认；operationId：x。', 'forge-context-retired');
    const nudge = user(s, '继续');

    const list = mod.readUserMessages(s);
    assert.deepEqual(list.messages.map(m => m.seq), [nudge, first], 'real user messages, newest first');
    assert.ok(!list.messages.some(m => m.seq === memo || m.seq === retired),
      'plugin-owned snapshots are user-role but not the user');
    assert.equal(list.totalMessages, 2);
    assert.equal(list.totalSubstantive, 1, 'a bare nudge is listed but is not a retainable requirement');
    assert.equal(list.messages.find(m => m.seq === nudge).substantive, false);
    assert.equal(list.messages.find(m => m.seq === first).truncated, false, 'short messages arrive whole');
    assert.match(list.readHint, /read \{seq/, 'the listing says how to get the rest, because it is a pointer');

    const indexOnly = mod.readUserMessages(s, {withText: false});
    assert.deepEqual(indexOnly.messages.map(m => m.seq), [nudge, first]);
    assert.ok(indexOnly.messages.every(m => m.text === '' && m.chars > 0), 'index mode keeps sizes, drops text');

    const oldest = mod.readUserMessages(s, {order: 'oldest', limit: 1});
    assert.deepEqual(oldest.messages.map(m => m.seq), [first]);
    assert.equal(oldest.nextOffset, 1, 'paging is announced, not implied');

    // The criterion is the same one the write-time gate and the protection
    // boundary use — one implementation, so the two cannot drift apart.
    assert.equal(mod.isRealUserEvent({type: 'user/message', data: {source: {kind: 'user'}}}), true);
    for (const kind of ['memo-recall', 'memo-recall-retired', 'forge-context-retired', 'compact-checkpoint', 'skill-catalog'])
      assert.equal(mod.isRealUserEvent({type: 'user/message', data: {source: {kind}}}), false, kind + ' is not the user');
  });

  await t.test('a tight budget shortens messages but never drops one', () => {
    const s = mk();
    const seqs = [
      user(s, '要求甲：压缩不许改写我的原话。'),
      user(s, '要求乙：证据要引到文件与行号。'),
      user(s, '要求丙：结论先行，别复述教科书。'),
      user(s, '要求丁：' + '这一条特别长，用来说明预算紧张时的降级行为。'.repeat(200)),
    ];
    const list = mod.readUserMessages(s, {maxChars: 150, perMessageChars: 120});
    assert.equal(list.messages.length, 4, 'no entry disappears, however tight the budget');
    assert.deepEqual([...list.messages].map(m => m.seq).sort((a, b) => a - b), [...seqs].sort((a, b) => a - b));
    assert.ok(list.messages.every(m => m.text.length > 0), 'every message keeps a readable opening');
    assert.ok(list.budget.usedChars <= 150, 'the page budget is a ceiling, not a suggestion');
    const long = list.messages.find(m => m.seq === seqs[3]);
    assert.equal(long.chars, '要求丁：'.length + '这一条特别长，用来说明预算紧张时的降级行为。'.length * 200, 'true length stays true');
    assert.equal(long.truncated, true, 'and it says so');
    assert.ok(list.messages.filter(m => m.seq !== seqs[3]).every(m => m.truncated === false), 'short ones are not shortened');
    assert.equal(list.budget.truncatedMessages, 1);

    const span = mod.readSpanUserMessages(s, seqs);
    assert.deepEqual(span.seqs, seqs, 'the span view keeps log order');
    assert.deepEqual(span.truncatedSeqs, [seqs[3]]);
    assert.deepEqual(span.substantiveSeqs, seqs, 'all four carry retainable content');
    const longInSpan = span.messages.find(m => m.seq === seqs[3]);
    assert.match(longInSpan.text, /^要求丁：/, 'head is preserved');
    assert.match(longInSpan.text, /…\[中间省略\]…/, 'middle omission marker is present when allowance >= floor');
    assert.match(longInSpan.text, /降级行为。$/, 'tail instruction at the end of a long/spliced user message is preserved');
  });

  await t.test('a candidate carries its span user messages, and the gate demand is visibly the same set', () => {
    const {s, inside, live} = spanSession();
    const list = mod.listCandidates(s);
    const candidate = list.candidates[0];
    assert.ok(candidate.sourceSeqs.includes(inside), 'the old user message is inside the span');
    assert.ok(!candidate.sourceSeqs.includes(live), 'the live input stays protected, out of every span');

    const embedded = candidate.userMessages.find(m => m.seq === inside);
    assert.ok(embedded, 'the candidate embeds the span user message — no paging expedition');
    assert.match(embedded.text, /^第一条要求：压缩时必须保留用户原话/, 'with the actual words, not a paraphrase');
    assert.equal(embedded.substantive, true);
    assert.ok(candidate.userMessages.every(m => candidate.sourceSeqs.includes(m.seq)), 'every embedded seq is in the span');
    assert.deepEqual(candidate.substantiveUserSeqs, [inside], 'and the demand is named where the writer looks');
    assert.deepEqual(candidate.substantiveUserSeqs, mod.readSpanUserInput(s, candidate.sourceSeqs).substantiveUserSeqs,
      'the listing and the write-time gate read the same set');
    assert.deepEqual(candidate.truncatedUserSeqs, [], 'short enough to arrive whole');
    const embeddedChars = list.candidates.reduce((sum, c) => sum + c.userMessages.reduce((k, m) => k + m.text.length, 0), 0);
    assert.ok(embeddedChars <= mod.USER_MESSAGE_LIST_CHARS, 'the whole listing shares one embed budget');

    const empty = mod.listCandidates(s).candidates.find(c => c.userMessages.length === 0);
    assert.ok(empty, 'a span without a user node embeds nothing rather than inventing one');
    assert.deepEqual(empty.substantiveUserSeqs, []);
  });

  await t.test('a summary written from the embedded text commits, and preview names the seqs it must cover', async () => {
    const {s, inside} = spanSession();
    const candidate = mod.listCandidates(s).candidates[0];
    const embedded = candidate.userMessages.find(m => m.seq === inside);
    // The writer's whole input: the candidate's own opening of the user message.
    const request = {operationId: 'um-preview', candidateId: candidate.candidateId, snapshotId: candidate.snapshotId,
      sourceSeqs: candidate.sourceSeqs,
      summary: {summary: '已验证的压缩摘要。', requirements: [{origin: 'user', text: embedded.text.slice(0, 40), sourceRefs: [inside]}]}};

    const preview = await mod.previewCompaction(deps, s, request);
    assert.equal(preview.mode, 'preview');
    assert.equal(preview.writes, 0);
    assert.ok(preview.spanUserMessages.seqs.includes(inside), 'the dry run says which user nodes are in play');
    assert.deepEqual(preview.spanUserMessages.substantiveUserSeqs, [inside]);
    assert.equal(preview.commitReady, true, 'a summary built from the embedded text passes the gain gate');

    const outcome = await mod.compactWithSummary(deps, s, request);
    assert.equal(outcome.receipt.status, 'committed', JSON.stringify(outcome.receipt));
    assert.deepEqual(outcome.summaryBlock.requirements[0].sourceRefs, [inside]);

    // After the commit the user's own words are off the surface — and the whole
    // point is that they are still enumerable and still readable by seq.
    const list = mod.readUserMessages(s);
    const after = list.messages.find(m => m.seq === inside);
    assert.ok(after, 'a compacted user message is still enumerated');
    assert.equal(after.onSurface, false, 'shadowed, which the listing reports instead of hiding it');
    assert.equal(typeof after.shadowedBy, 'number', 'and it names the summary that replaced it');
    const restored = mod.readAll(mod.buildBlockIndex(s), after.blockId);
    assert.equal(restored.text, '第一条要求：压缩时必须保留用户原话，别改写我的约束。',
      'the original is one read away, byte for byte');
    assert.ok(!mod.listCandidates(s).candidates.some(c => c.sourceSeqs.includes(inside)), 'and it is no longer proposed for compression');
    assert.ok(!list.messages.some(m => m.seq === after.shadowedBy), 'the replacement node is not mistaken for the user');
  });

  await t.test('the host tool serves user messages, and candidates carry them through the tool surface', async () => {
    const host = await loader.import(pathToFileURL(path.resolve(__dirname, '../../dsh-project-forge/lib/host-tools.cjs')).href, parent, {});
    const registered = [];
    const {defineTool} = await seam('dsh-tools');
    host.installHostTools({
      effect() {}, get: n => n === 'agentPresets' ? {serviceFor: () => ctx.compaction} : ctx.get(n),
      tools: {register: tool => registered.push(tool)},
    }, () => { throw Error('unexpected engine RPC'); }, defineTool, {sync: async () => {}});
    const tool = registered.find(t => t.name === 'forge_context');
    assert.ok(tool, 'forge_context is registered by the host');
    const properties = tool.parameters.properties;
    assert.ok(properties.action.enum.includes('user_messages'), 'the action is in the compiled schema the model sees, not a string it must guess');
    assert.ok(properties.order.enum.includes('oldest') && properties.withText.type === 'boolean', 'and so are its parameters');
    assert.match(String(tool.description), /user_messages/, 'the description teaches the action: an undiscoverable capability is not a capability');
    assert.match(String(tool.description), /userMessages/, 'and that candidates already embed the span user messages');

    const {s, inside} = spanSession();
    const agent = {session: s, ctx};
    const listed = JSON.parse(await tool.execute({action: 'user_messages'}, {agent}));
    assert.ok(listed.messages.some(m => m.seq === inside && m.text.startsWith('第一条要求')), 'the tool hands back the user words');
    const indexOnly = JSON.parse(await tool.execute({action: 'user_messages', withText: false, limit: 5}, {agent}));
    assert.ok(indexOnly.messages.length > 0 && indexOnly.messages.every(m => m.text === ''), 'withText:false is an index, not a truncation');
    const candidates = JSON.parse(await tool.execute({action: 'candidates'}, {agent}));
    assert.ok(candidates.candidates.some(c => c.userMessages.some(m => m.seq === inside)), 'candidates embed the span user messages through the tool surface');
  });
};
