'use strict';
// 离线回放判据：从真实会话日志复现三种压缩失败病因，不加载内核。
//
// 为什么要有判据而不是直接调内核：插件调用的配对谓词
// `toolPairingBalancedAfter` 住在 @deepseek-ai/dsh-compaction（app.asar 内），
// 调它就不算离线；凭直觉重写又会漂移。所以本模块**镜像内核的记账规则**，
// 规则是从内核源码读出来的，不是猜的：
//
//   assistant/message -> +(message.content 里 tool-call 块的个数)
//   tool/result       -> -1
//   其余（含 tool/call 事件本身） -> 0
//
// 并令 cutBalanced[i] = 「surface[i] 之前那个切口，没有未配对的工具调用跨过」。
// 内核的 Before(seq)=cutBalanced[i]、After(seq)=cutBalanced[i+1]。
//
// 关键：日志里独立的 `tool/call` 事件对计数贡献为 0 —— 调用是内嵌在
// assistant/message 的 content 块里的。把 tool/call 事件当成 +1 是桩测绿、
// 真机错的第一大来源。
//
// 镜像是否仍然与内核一致，由 tests/replay.test.cjs 在内核可达时抽样对账。

const fs = require('node:fs');
const zlib = require('node:zlib');

const { scanZstdFrames } = require('../../scripts/lib/session-log.cjs');

/** 读一份 zstd 分帧会话日志，返回记录数组（首条是 session 头）。 */
function readRecords(logPath) {
  const raw = fs.readFileSync(logPath);
  const { frames } = scanZstdFrames(raw);
  let text = '';
  for (const frame of frames) {
    text += zlib.zstdDecompressSync(raw.subarray(frame.start, frame.end)).toString('utf8');
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** 内核 eventDelta 的镜像：一个 surface 事件让「未完成调用数」变化多少。 */
function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) return 0;
    return content.filter((block) => block?.type === 'tool-call').length;
  }
  if (event?.type === 'tool/result') return -1;
  return 0;
}

/**
 * 从日志记录重建 surface。
 *
 * surfaceOp 语义：'append' 追加；{op:'replace',startSeq,endSeq} 先摘掉该区间
 * 再把这条事件本身追加进去。被摘掉的那些 seq 就是「被遮蔽」——候选若还在引用
 * 它们，说明候选是针对旧 surface 签发的。
 */
function buildSurface(records) {
  const events = new Map();
  const seqs = [];
  const shadowed = [];

  for (const record of records) {
    if (typeof record.seq !== 'number') continue;
    events.set(record.seq, record);
    const op = record.surfaceOp;
    if (op === 'append') {
      seqs.push(record.seq);
    } else if (op && typeof op === 'object' && op.op === 'replace') {
      const lo = Math.min(op.startSeq, op.endSeq);
      const hi = Math.max(op.startSeq, op.endSeq);
      for (let i = seqs.length - 1; i >= 0; i -= 1) {
        if (seqs[i] >= lo && seqs[i] <= hi) {
          shadowed.push(seqs[i]);
          seqs.splice(i, 1);
        }
      }
      if (!seqs.includes(record.seq)) seqs.push(record.seq);
    } else if (op === undefined) {
      // 非 surface 事件（tool/call、step/* 等）：参与记账查询，但不在面上。
    }
  }

  return { seqs, events, shadowed };
}

/**
 * 计算每个切口的平衡态。cuts[i] 表示「seqs[i] 之前」的切口。
 * 返回 { cuts, orphanAt }：orphanAt 非空表示遇到没有对应调用的 result
 * （内核在这种情况下是 throw，不是 return false）。
 */
function cutBalances(seqs, events) {
  const cuts = [true];
  let inProgress = 0;
  let orphanAt = null;

  for (const seq of seqs) {
    const event = events.get(seq);
    if (event === undefined) throw new Error(`surface seq ${seq} 没有对应日志事件（surface 损坏）`);
    inProgress += eventDelta(event);
    if (inProgress < 0) {
      orphanAt = seq;
      return { cuts, orphanAt, inProgress };
    }
    cuts.push(inProgress === 0);
  }

  return { cuts, orphanAt, inProgress };
}

/** 病因一：某个切口处有未配对的调用跨过 -> 从这里切会把调用与结果分开。 */
function findSplitToolPair(seqs, cuts) {
  for (let i = 1; i < cuts.length - 1; i += 1) {
    if (cuts[i] === false) {
      return { cutIndex: i, seqBefore: seqs[i - 1], seqAfter: seqs[i] };
    }
  }
  return null;
}

/** 病因二：所有内部切口都不平衡 -> 切不开，只能整段保护。 */
function findUnpairableSurface(seqs, cuts) {
  if (seqs.length < 2) return null;
  const interior = cuts.slice(1, cuts.length - 1);
  if (interior.some(Boolean)) return null;
  return { surfaceLength: seqs.length, firstSeq: seqs[0], lastSeq: seqs[seqs.length - 1] };
}

/** 病因三：候选引用的 seq 已被 replace 遮蔽 -> 候选是针对旧 surface 签发的。 */
function findShadowed(shadowed) {
  if (!shadowed.length) return null;
  return { count: shadowed.length, earliest: Math.min(...shadowed) };
}

module.exports = {
  readRecords,
  eventDelta,
  buildSurface,
  cutBalances,
  findSplitToolPair,
  findUnpairableSurface,
  findShadowed,
};
