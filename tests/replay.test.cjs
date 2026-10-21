'use strict';
// WP0 回放闸门：用真实会话日志复现三种失败病因。
//
// 这个文件存在的理由：三次翻车都是「桩测绿、真机错」。桩测用的是我们想象的
// 事件形状，真实日志用的是内核实际写出来的形状，两者不等价——例如独立的
// tool/call 事件在配对计数里贡献为 0，调用其实内嵌在 assistant/message 的
// content 块里。所以断言必须跑在真实日志上。
//
// 运行：node --test tests/replay.test.cjs
// 语料：DSH_REPLAY_LOG=<单份日志> 指定；否则自动扫 ~/.dsh/sessions 取最大的几份。

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { findSessionLogs } = require('../scripts/lib/session-log.cjs');
const oracle = require('./lib/replay-oracle.cjs');

const MAX_LOGS = 4;
const SESSIONS_ROOT = process.env.DSH_SESSIONS_ROOT || path.join(os.homedir(), '.dsh', 'sessions');

/** 真实日志语料：显式指定优先，否则按体积取最大的几份。 */
function corpus() {
  const pinned = process.env.DSH_REPLAY_LOG;
  if (pinned) return fs.existsSync(pinned) ? [pinned] : [];
  let logs = [];
  try {
    logs = findSessionLogs(SESSIONS_ROOT);
  } catch {
    return [];
  }
  return logs
    .map((entry) => ({ ...entry, size: fs.statSync(entry.path).size }))
    .filter((entry) => entry.size > 4096)
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_LOGS)
    .map((entry) => entry.path);
}

const LOGS = corpus();

test('回放闸门：真实日志可离线解码并重建 surface', (t) => {
  if (!LOGS.length) {
    t.skip(`没有可用会话日志（${SESSIONS_ROOT}）；设 DSH_REPLAY_LOG 指向一份 .jsonl.zstd`);
    return;
  }
  for (const logPath of LOGS) {
    const records = oracle.readRecords(logPath);
    assert.ok(records.length > 1, `${logPath} 应含事件记录`);
    const surface = oracle.buildSurface(records);
    assert.ok(surface.seqs.length > 0, `${logPath} 应重建出非空 surface`);
    console.log(
      `  ${path.basename(path.dirname(logPath))}: 记录 ${records.length} · surface ${surface.seqs.length} · 被遮蔽 ${surface.shadowed.length}`,
    );
  }
});

test('病因一 split-tool-pair：能找到会切断调用与结果的切口', (t) => {
  if (!LOGS.length) {
    t.skip('无语料');
    return;
  }
  const witnesses = [];
  for (const logPath of LOGS) {
    const records = oracle.readRecords(logPath);
    const { seqs, events } = oracle.buildSurface(records);
    const { cuts, orphanAt } = oracle.cutBalances(seqs, events);
    if (orphanAt !== null) continue; // 孤儿结果属病因 B 的边界，这里跳过
    const hit = oracle.findSplitToolPair(seqs, cuts);
    if (hit) witnesses.push({ log: path.basename(logPath), ...hit });
  }
  assert.ok(witnesses.length > 0, '真实语料应至少有一份存在不平衡切口（否则说明判据或语料有问题）');
  const first = witnesses[0];
  console.log(`  命中 ${witnesses.length} 份；例：切口在 seq ${first.seqBefore} 与 ${first.seqAfter} 之间`);
  // 证据可定位：两个 seq 必须真实存在于该日志事件表
  assert.ok(Number.isInteger(first.seqBefore) && Number.isInteger(first.seqAfter), '证据必须带可定位的 seq');
});

test('病因二 unpairable-surface：窗口内所有切口都不平衡时可复现', (t) => {
  if (!LOGS.length) {
    t.skip('无语料');
    return;
  }
  // 真实语料里不一定恰好存在「整段不可切」的会话，所以用真实事件形状
  // 构造一个窗口：从第一个 tool-call 块所在消息起，截到它的结果之前。
  const logPath = LOGS[0];
  const records = oracle.readRecords(logPath);
  const { seqs, events } = oracle.buildSurface(records);

  // 找一个「调用之后、结果之前还夹着别的事件」的交换：只有这种窗口才存在
  // 真正的内部切口，也才谈得上「全都不平衡」。
  let window = null;
  for (let start = 0; start < seqs.length && !window; start += 1) {
    const delta = oracle.eventDelta(events.get(seqs[start]));
    if (delta <= 0) continue;
    let open = delta;
    for (let end = start + 1; end < seqs.length; end += 1) {
      open += oracle.eventDelta(events.get(seqs[end]));
      if (open === 0) {
        if (end - start >= 2) window = seqs.slice(start, end); // 止于结果之前
        break;
      }
    }
  }
  assert.ok(window, '日志里应有「调用与结果之间夹着其他事件」的完整交换');
  const counts = oracle.cutBalances(window, events);
  assert.equal(counts.orphanAt, null, '这段窗口不应出现孤儿结果');
  const hit = oracle.findUnpairableSurface(window, counts.cuts);
  assert.ok(hit, '切在调用与结果之间的窗口，应当没有任何平衡切口');
  console.log(`  复现：窗口 ${hit.surfaceLength} 个节点，seq ${hit.firstSeq}→${hit.lastSeq} 全段不可切`);
});

test('病因三 shadowed：replace 遮蔽过的 seq 可定位', (t) => {
  if (!LOGS.length) {
    t.skip('无语料');
    return;
  }
  let found = 0;
  let earliest = null;
  for (const logPath of LOGS) {
    const { shadowed } = oracle.buildSurface(oracle.readRecords(logPath));
    const hit = oracle.findShadowed(shadowed);
    if (!hit) continue;
    found += 1;
    earliest = earliest === null ? hit.earliest : Math.min(earliest, hit.earliest);
  }
  assert.ok(found > 0, '真实语料应存在被 replace 遮蔽的 seq（候选失效的来源）');
  assert.ok(Number.isInteger(earliest), '遮蔽证据必须带最早失效 seq');
  console.log(`  命中 ${found} 份；最早被遮蔽 seq = ${earliest}`);
});

test('阴性对照：纯文本 surface 不得被判出任何病因', () => {
  // 证明检测器不是恒真：一段没有任何工具调用的 surface，所有切口都平衡。
  const events = new Map();
  const seqs = [];
  for (let i = 0; i < 6; i += 1) {
    seqs.push(i);
    events.set(i, { type: 'assistant/message', seq: i, data: { message: { content: [{ type: 'text', text: `t${i}` }] } } });
  }
  const { cuts, orphanAt } = oracle.cutBalances(seqs, events);
  assert.equal(orphanAt, null);
  assert.ok(cuts.every(Boolean), '纯文本 surface 的每个切口都应平衡');
  assert.equal(oracle.findSplitToolPair(seqs, cuts), null);
  assert.equal(oracle.findUnpairableSurface(seqs, cuts), null);
});

test('孤儿结果：没有对应调用的 result 必须被识别而不是静默通过', () => {
  const events = new Map();
  const seqs = [0, 1];
  events.set(0, { type: 'tool/result', seq: 0, data: {} });
  events.set(1, { type: 'assistant/message', seq: 1, data: { message: { content: [] } } });
  const { orphanAt } = oracle.cutBalances(seqs, events);
  assert.equal(orphanAt, 0, '孤儿结果应定位到首个越界 result 的 seq');
});
