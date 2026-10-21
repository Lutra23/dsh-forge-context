#!/usr/bin/env node
/**
 * fold-sim.mjs — 上下文压缩算法对照模拟器（学习用，不碰生产）
 *
 * 对照两种策略，二者使用相同的“压缩节奏”（每 2 个阶段折一次）：
 *
 *   baseline：每轮把“旧摘要 + 新内容”混在一起重新写一遍。
 *             单轮保留率 ρ=0.5，早期信息按 ρ^k 指数衰减。
 *
 *   fold：只折“上次折叠之后新增的那一段”，旧摘要卡不动；
 *         T1 卡攒够 8 张才做一次 T2 蒸馏（保留 1/4），
 *         已折过的内容不会因为后面的压缩继续变薄。
 *
 * 指标：
 *   R    = 第 1 阶段定下的目标/决策，仍可被找回的比例（渐近信息保留率）。
 *   hit  = 压缩发生后的第一拍，前缀缓存还能复用的比例。
 *           baseline 每次重写整个上下文 → 0%；
 *           fold 只替换尾部增量，旧前缀不动 → 高命中。
 *
 * 运行：node scripts/fold-sim.mjs [phases]
 *   默认 20 个阶段，每个阶段新增 10,000 tokens，每 2 阶段折一次。
 */

const PHASES = Math.max(2, Number(process.argv[2] ?? 20) || 20);
const TOKENS_PER_PHASE = 10_000;
const FOLD_EVERY = 2;

const BASELINE_RETENTION = 0.5;   // 论文区间 0.4–0.6 的中值
const BASELINE_SUMMARY_RATIO = 0.15;
const T1_RETENTION = 1 / 8;       // 工具块约 1/24，这里取全块中位 1/8
const T2_TRIGGER = 8;             // 8 张 T1 卡蒸馏成 1 张 T2 卡
const T2_RETENTION = 1 / 4;

const pct = (x, digits = 4) => `${(x * 100).toFixed(digits)}%`;
const pad = (s, n) => String(s).padStart(n);

const rows = [];

let baseCtx = 0;
let baseR = 1;

let foldCtx = 0;
let foldPending = 0;
let foldT1 = [];
let foldT2 = 0;
let foldR = 1;

for (let phase = 1; phase <= PHASES; phase += 1) {
  baseCtx += TOKENS_PER_PHASE;
  foldCtx += TOKENS_PER_PHASE;
  foldPending += TOKENS_PER_PHASE;

  if (phase % FOLD_EVERY !== 0) continue;

  // ── baseline：把整个上下文重写成一张摘要 ────────────────────────────────
  const baselineFolded = baseCtx;
  const baselineAfter = baseCtx * BASELINE_SUMMARY_RATIO;
  baseR *= BASELINE_RETENTION;
  const baselineHit = 0; // 前缀被整体重写，压缩后第一拍没有可复用前缀
  baseCtx = baselineAfter;

  // ── fold：只折本轮增量；旧 T1/T2 卡原样保留 ──────────────────────────────
  const oldBlocks = foldCtx - foldPending; // 折叠前的旧块体积
  const t1 = foldPending * T1_RETENTION;
  foldPending = 0;
  foldT1.push(t1);
  const distilled = foldT1.length >= T2_TRIGGER;

  if (distilled) {
    const t1Mass = foldT1.reduce((a, b) => a + b, 0);
    foldT2 += t1Mass * T2_RETENTION;
    foldT1 = [];
  }

  foldCtx = foldT1.reduce((a, b) => a + b, 0) + foldT2 + foldPending;
  // T2 蒸馏把整段旧 T1 前缀换成一个新块，这一拍前缀缓存归零；
  // 其余轮次只替换尾部增量，旧前缀继续命中。上限 1 防止分母变小后超过 100%。
  const foldHit = distilled ? 0 : foldCtx > 0 ? Math.min(1, oldBlocks / foldCtx) : 0;
  foldR = foldT2 > 0 ? T1_RETENTION * T2_RETENTION : T1_RETENTION;

  rows.push({
    event: phase / FOLD_EVERY,
    baselineFolded,
    baselineAfter,
    baseR,
    baselineHit,
    t1,
    foldAfter: foldCtx,
    foldR,
    foldHit,
  });
}

console.log('');
console.log('上下文压缩对照模拟：baseline（每轮重压全历史） vs fold（只折增量 + T1/T2）');
console.log(`参数：${PHASES} 个阶段 × ${TOKENS_PER_PHASE.toLocaleString()} tokens，每 ${FOLD_EVERY} 阶段折一次；`);
console.log(`      baseline ρ=${BASELINE_RETENTION}，摘要占 ${BASELINE_SUMMARY_RATIO * 100}%；fold T1 保留 ${T1_RETENTION}，T2 保留 ${T2_RETENTION}。`);
console.log('');
console.log('evt | baseline fold(源) | base ctx | base R    | base hit | fold T1 | fold ctx | fold R   | fold hit');
console.log('----+-------------------+----------+-----------+----------+---------+----------+----------+---------');
for (const r of rows) {
  console.log(
    `${pad(r.event, 3)} | ${pad(Math.round(r.baselineFolded).toLocaleString(), 17)} | ${pad(Math.round(r.baselineAfter).toLocaleString(), 8)} | ${pad(pct(r.baseR), 9)} | ${pad(pct(r.baselineHit, 1), 8)} | ${pad(Math.round(r.t1).toLocaleString(), 7)} | ${pad(Math.round(r.foldAfter).toLocaleString(), 8)} | ${pad(pct(r.foldR), 8)} | ${pad(pct(r.foldHit, 1), 8)}`,
  );
}

const last = rows[rows.length - 1];
console.log('');
console.log('读法：');
console.log('  R     = 第 1 阶段定下的目标/决策，经过 k 次压缩后还能被找回的比例。');
console.log('  hit   = 压缩后第一拍，前缀缓存仍可复用的比例；两次压缩之间的普通回合两边都能命中旧前缀。');
console.log('');
console.log('结论：');
console.log(`  baseline：第 1 阶段的信息经过 ${last.event} 次重压后只剩 ${pct(last.baseR)}（0.5^${last.event}），每轮继续乘 0.5。`);
console.log(`  fold    ：T1 保留 ${pct(T1_RETENTION)}；攒满 ${T2_TRIGGER} 张 T1 后 T2 蒸馏一次，保留 ${pct(last.foldR)}，之后不再随轮数下降。`);
console.log(`  差距    ：${last.baseR > 0 ? (last.foldR / last.baseR).toFixed(1) : '∞'}×；baseline 每次压缩把前缀缓存归零，fold 的旧前缀继续命中。`);
console.log('');
console.log('一句话：压缩算法的好坏，不是看“这次压得多狠”，而是看“压了 k 轮之后，第 1 轮的目标还在不在”。');
