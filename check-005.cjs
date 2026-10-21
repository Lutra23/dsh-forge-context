// 0.0.5 自检：确认三条修正已进入 dist。
// 关键：dist 里的中文被 esbuild 转成「反斜杠+u+4hex」，所以要先解码再检索。
// 这里用 String.fromCharCode(92) 拼出反斜杠，绕开 shell 与 JS 的双层转义。
const fs = require('node:fs');
const BACKSLASH = String.fromCharCode(92);
const d = fs.readFileSync('dist/index.js', 'utf8');
const decoded = d.replace(
  new RegExp(BACKSLASH + BACKSLASH + 'u([0-9a-fA-F]{4})', 'g'),
  (_m, h) => String.fromCharCode(parseInt(h, 16)),
);
const probes = {
  'P0-1 孤儿结果分支': 'orphan tool result',
  'P0-1 seq离面分支': 'is not on the current surface',
  'P0-2 澄清tool-call': '补 tool-call 解决不了它',
  'P0-2 差集多出': '项多出（',
  'P1 熔断消息': '同一类校验连续拒绝',
  'P1 阈值常量': 'maxConsecutiveRefusals',
};
let bad = 0;
for (const [k, v] of Object.entries(probes)) {
  const ok = decoded.includes(v);
  console.log('  ' + (ok ? 'PASS' : 'FAIL') + '  ' + k);
  if (!ok) bad += 1;
}
console.log('0.0.5 修正已入包: ' + (bad === 0));
process.exit(bad === 0 ? 0 : 1);
