// 0.0.5 发版前验收件：确认三条修正确实进了 dist。
//
// 两个坑都写进脚本里，别再犯：
//  1. esbuild 会把中文转成「字面反斜杠 + u + 4hex」，用原文 includes 必然落空。
//  2. 只断言目标是不够的 —— 探针本身可能坏了。所以先跑阳性对照：一个 0.0.3
//     就存在的中文串必须能被同一条解码路径检出来，检不出就说明是探针的问题。
const fs = require('node:fs');

const dist = fs.readFileSync('dist/index.js', 'utf8');
const decoded = dist.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));

// ── 阳性对照：已知在更早版本就存在的中文串，解码后必须命中 ──
const CONTROL = '校验拒绝（零写入，不计失败预算）';
console.log('=== 阳性对照 ===');
console.log('  探针可解码已知中文串: ' + decoded.includes(CONTROL));
if (!decoded.includes(CONTROL)) {
  console.log('  解码路径失效，下面的断言全部不可信。中止。');
  process.exit(2);
}

// ── 目标断言 ──
const keys = {
  'P0-1 病因a seq不在surface': 'is not on the current surface',
  'P0-1 病因b 孤儿result': 'orphan tool result',
  'P0-1 出路a 换曲面': '候选是在另一版 surface 上选的',
  'P0-1 出路b 别重试': '反复重试同一候选不会通过',
  // P0-2 在入口校验处（tools.ts:699），必须带差集与那句澄清
  'P0-2 多出项计数': '项多出（',
  'P0-2 缺失项计数': '项缺失（',
  'P0-2 澄清tool-call': '补 tool-call 解决不了它',
  'P0-2 回填指引': '把 sourceSeqs 整个省略',
  'P0-2 顺序错乱': '顺序被打乱',
  'P1 熔断消息': '同一类校验连续拒绝',
  'P1 阈值常量': 'maxConsecutiveRefusals',
  // ── WP1 候选身份解耦 ──
  'WP1 遮蔽错误码': 'SPAN_SHADOWED',
  'WP1 遮蔽提示': '个节点已不在当前面上',
  'WP1 补tool-call无效': '补 tool-call 解决不了它',
  'WP1 snap混用拦截': 'snap-vs-span',
  // ── WP3 状态可读性 ──
  'WP3 needTokens 字段': 'needTokens',
  'WP3 闸门字段': 'gate',
  'WP3 人话提示': '距整理线还差',
  'WP3 建议区间': '建议区间',
  // ── 2026-10-20 pairing 本地化（现场故障：压缩一次都没成功过）──
  // 旧守卫整面折叠、缓存假定纯尾部追加，surface 重排后抛错或静默给反值；
  // 改为只折叠候选范围。以下四条守住「换成本地实现」与「新增的第三种拒绝」。
  'PAIR 本地折叠已接入': 'pairingForRange',
  'PAIR 内核整面守卫已移除': null, // 见下方 removedKeys：出现即失败
  'PAIR 范围留未闭合的拒绝': 'tool call(s) unanswered',
  'PAIR 缺事件按病因分开': 'cannot be resolved',
  // 前缀缺陷必须被 clamp 记录（prefixFault）而不是中止查询 —— 否则一处历史
  // 缺陷会把整个会话的候选永久否决，正是「一次都没成功过」的根因形态。
  'PAIR 前缀缺陷字段': 'prefixFault',
  'PAIR 新签名含 surfaceNodes': 'surfaceNodes',
};

// 必须「不存在」的字符串：这些若回到 dist，说明旧实现被重新引入。
const removedKeys = {
  'PAIR 旧内核守卫调用': 'toolPairingBalancedBefore',
  'PAIR 旧内核守卫调用(After)': 'toolPairingBalancedAfter',
  'PAIR 旧单句归因文案': 'orphan tool result, not a missing tool-call',
};

console.log('');
console.log('=== 目标断言 ===');
let pass = 0;
let fail = 0;
for (const [name, key] of Object.entries(keys)) {
  if (key === null) continue; // marker entry; asserted through removedKeys instead
  const ok = decoded.includes(key);
  console.log('  ' + (ok ? 'PASS' : 'FAIL').padEnd(5) + name);
  if (ok) pass += 1;
  else fail += 1;
}

// 「必须消失」的断言：旧实现若被重新引入，这里变红。
console.log('');
console.log('=== 必须消失（旧实现回归检测）===');
for (const [name, key] of Object.entries(removedKeys)) {
  const gone = !decoded.includes(key);
  console.log('  ' + (gone ? 'PASS' : 'FAIL').padEnd(5) + name);
  if (gone) pass += 1;
  else fail += 1;
}
console.log('');
console.log('  ' + pass + ' pass / ' + fail + ' fail');
process.exit(fail === 0 ? 0 : 1);
