# 施工图 · dsh-forge-context 0.1

> 状态：草案，待主人裁决  
> 基线：0.0.5（253,859 B / 36 文件 / sha256 `8065C165…56D2672` 系列）  
> 目标：把「压缩插件在真实使用中会把人卡住」这件事从根上解决

---

## 0. 一句话判据

**一个需要靠猜才能正确使用的接口，本身就是缺陷。**

今天六个问题里有三个是我判断错的，但其中两个错因是插件没给出可判定的事实：
把 `paused` 误读成「整理完成」、把「未达 15%」误读成「闸门坏了」。
错在我，但**不给出数字和动作的 status 让我只能猜**——这是设计缺陷。

---

## 1. 证据：今天真实吃亏的六处

| # | 现象 | 实测证据 | 性质 |
|---|---|---|---|
| E1 | 用户说新话 → 全部候选作废 | 先取 candidates，主人发一条消息，再提交即 `STALE_SNAPSHOT`；`spanPolicy` 明写"只在新真实用户消息失效" | 架构 |
| E2 | 坏候选签发时放行、提交时才拒 | `compact_batch` 8 项中 `cand:61e030371289` 报 `INVALID_SPAN`，其余 7 项 committed | 流程 |
| E3 | `status` 不给可执行信息 | `phase: paused` + 闸门锁，`reason` 里无 `needTokens`；我误判为插件缺陷 | 可观测性 |
| E4 | `snap:` 与 `span:` 两套身份 | 拿 `status.snapshotId`（snap:）提交才学到区别 | 接口 |
| E5 | 一次整理拆成 12 个事务 | 今日 7 + 5 次 committed，每次重写历史 | 成本（未测） |
| E6 | 首条用户消息无显式保护 | `protectionCounts` 只有 system-head / instruction / latest-user-input | 隐患 |

---

## 2. 设计原则

1. **给数字，不给形容词。** 所有状态必须能推出「下一步做什么、还差多少」。
2. **坏消息早说，且说在签发时。** 提交期只做复验，不做首次发现。
3. **每次改动必须能离线复现失败。** 今天三次翻车（esbuild 转义假阴性、P0-2 落点加在下游、WP3 第一版方向反了）全部是「桩测绿、真机错」。WP0 是地基，不做则后面全部不可信。

---

## 3. 工作包

### WP0 · 真实会话回放闸门 ← 地基，必须第一个做

**靶点**：新建 `test/replay.test.cjs`（但见 §6-Q1，可能需要改为 `scripts/`）

**改法**：从 `~/.dsh/sessions/*.jsonl` 抽取真实事件流，构造三个夹具：
- `unpairable`：孤儿 tool/result（今天 `cand:61e030371289` 的形状）
- `split-tool-pair`：切点落在 call 与 result 之间
- `shadowed`：候选 seq 已被上一次压缩遮蔽

**验收**：每个夹具在**离线**下复现出对应错误码；把 0.0.5 的修复回滚，测试必须变红。

**为什么是地基**：WP1/WP2/WP9 的验收都依赖"能在本地造出真机形状的坏样本"。没有它，我只会继续写"看起来对"的桩测。

---

### WP1 · 候选身份与尾部增长解耦 ← 最高价值

**靶点**：`src/tools.ts` 的 `issuedCandidate()`、`:699` 的 mismatch 分支

**现状**：`candidate.snapshotId !== computeSpanId(readContextSnapshot(session))` —— 整面哈希比对。用户一说话，全盘作废。

**改法**：候选身份改为**自身 seq 集的有效性**：
1. 所有 seq 仍在 surface nodes 中
2. 均未被遮蔽（不在已有 summary 的 shadowedRange 内）
3. 提交时照旧复验配对平衡

新增错误码 `SPAN_SHADOWED`，`detail` 带最早失效 seq 与遮蔽它的 compactionId。

**验收**：取候选 → 插入一条真实用户消息 → 提交旧候选**成功**；把候选里的一个 seq 人为遮蔽 → 报 `SPAN_SHADOWED` 并点名该 seq。

**风险**：这可能是在推翻内核的**有意设计**（见 §6-Q2）。

---

### WP2 · 签发即预检

**靶点**：`src/tools.ts` 的 `listCandidates`

**改法**：签发时跑一次配对与遮蔽预检，候选带 `submittable: boolean` / `blockedBy: 'unpairable' | 'split-tool-pair' | 'shadowed'`。

**关键约束**：这是**advisory-only**。提交期必须照旧复验——预检与提交之间 surface 会变（E1 的教训不能用一份过期预检来担保）。

**验收**：对含孤儿 result 的段取 candidates，该候选 `submittable:false` 且 `blockedBy:'unpairable'`；`compact_batch` 只收到可提交项。

---

### WP3 · 闸门范围纠正 + status 可读性

**靶点**：`src/tools.ts` 的闸门判定、`src/auto-tidy.ts` 的 status 渲染

**改法 A（闸门）**：维护期只挡**写入与 shell**，放行只读检索（web_search / git_search / grep / read）。
今天 `web_search` 被挡三次，直接烧穿了整轮整理的失败预算。

**改法 B（status）**：
```json
"next": {
  "action": "compact" | "wait" | "escape" | "none",
  "needTokens": 22472,
  "targets": { "autoTidy": 350000, "targetHigh": 150000 },
  "gate": "locked-until-targetHigh",
  "hint": "未达 15% 门槛，闸门保持锁定；这是设计行为，不是故障"
}
```
同时把 `paused` 的语义写清：**本轮失败退出**，不是"整理完成"。

**验收**：压力越 `autoTidy` 未达 `targetHigh` 时，`next.needTokens` 与 `requestTokens - targetHigh` 误差 ≤5%；维护期调 `web_search` 成功。

---

### WP4 · 维护期失败归因

**靶点**：`src/auto-tidy.ts` 的 `failed()`

**改法**：被闸门拒绝的调用归类为零写 refusal，不占 `failures` 预算。

**验收**：维护期连续被拒 5 次后，`automatic.failures` 仍为 0，`consecutiveRefusals` 正常增长并在 4 次时熔断（0.0.5 已实现熔断，此处只改计数归属）。

---

### WP5 · 死锁逃生口

**靶点**：`src/auto-tidy.ts` + `src/tools.ts`

**改法**：无安全候选且 `paused` 时，`next.action = 'escape'`，给三选项：
1. `forceUnlock`（清闸门，写审计条目到账本）
2. 等待 `retainTokens` 窗口自然增长
3. 提示"重启宿主"

`forceUnlock` **不设密码**——这不是安全边界，是可用性阀。但必须落审计条目（谁、何时、当时压力）。

**验收**：构造全保护段（`protectedTokens ≈ visibleTokens`），status 给出 `escape` 三选项；调 `forceUnlock` 后闸门放开且账本出现审计条目。

---

### WP6 · 首条用户消息：抽取式，而非硬保护

**靶点**：`src/compaction/protection.ts`

**这是我自己方案里最需要修正的一条。** 最初想照 Roo Code「永不压缩首条消息」，
但那会把待压区间**劈成两段**，而内核 `compactRegion` 只收单区间（WP6/0.0.3 已量过）——
等于用一次保护换来一个永久不可压的孤岛。

**改法**：不做硬保护，做**抽取式固化**：
1. 压缩首条消息所在 span 时，把该消息全文写入 `summary.pinned`
2. 校验 `pinned` 逐字等于原文（去除首尾空白后）
3. 校验通过才允许遮蔽

**验收**：三次连续压缩后，首条用户消息原文仍能从 `pinned` 逐字取回；硬保护版本（对照）在第二次压缩时报 `INVALID_SPAN`——证明硬保护这条路走不通。

---

### WP7 · 摘要长出可操作字段

**靶点**：`src/summary.ts`

**改法**：在 `requirements / decisions / openIssues` 之外加：
- `nextMove`：下一步具体动作
- `files`：涉及文件路径
- `shadowedRanges`：本次遮蔽覆盖的 seq 区间

并在摘要末尾固定一行「如何找回」：说明原文仍在日志，可用 `receipt` / `search` 按 seq 取回。

**理由**：今天最大的失忆点不是删除，是**模型不知道那里有东西可取**（主人问过"压缩真能保持记忆吗"，当时结论是"索引比删除更致命"）。

**验收**：摘要 JSON 必含 `nextMove`；覆盖率闸门照旧通过；生成后的压缩块里能检索到"找回"指引。

---

### WP8 · 硬令牌留存校验

**靶点**：`src/summary.ts` 的覆盖率闸门

**改法**：从 span 正文抽取硬令牌——文件路径、`vX.Y.Z` 版本、大写常量名、64 位 hex——要求摘要至少覆盖 N%（暂定 80%），不足报 `INVALID_SUMMARY` 并列出缺失令牌。

**定位**：**这是下限闸门，不是质量度量。**
今天 12 次提交全部 `semanticCompleteness: not-verified`，我写的摘要好不好没有任何反馈回路。WP8 只能防"漏掉关键标识符"，防不了"理解错了"。

**验收**：构造含 5 个硬令牌的 span，摘要漏 2 个 → 拒绝并点名；漏 0 个 → 通过。

---

### WP9 · 相邻候选合并为单区间

**靶点**：`src/tools.ts` 的 `listCandidates`

**改法**：相邻/重叠且中间无保护节点的候选合并为一个单区间候选，合并后**重跑配对校验**（合并后切点可能落在新位置）。

**收益**：今天 12 次事务 → 预计 3–4 次。直接减少历史重写次数（E5）。

**取舍（必须写清）**：合并会降低摘要精细度——不同主题的段落混进一份摘要。**所以合并只应在两候选主题相近时做**，判据用 `classification` 与 `stageRefs`；跨阶段不合并。

**验收**：相邻两候选合并后 `compactionId` 只有一个；回收率 ≥ 分开提交的 90%；跨阶段的相邻候选**不**合并。

---

### WP10 · 工具结果指针化（0.1.0，需先答 §6-Q3）

**靶点**：新模块 + `summary.ts` schema v2

**改法**：工具结果不复制正文，留 `-> result N` 指针，配 `recall` 工具按指针取回。

**收益依据**：dsh-compaction-instant 实测工具密集会话压到 **9.0%**，主要来源正是「工具结果零成本」。而它同一声明纯文本只到 68.3%——**我们的 LLM 摘要派优势区间在叙事型历史**。

**前提**：会话日志必须真的只增不改。若宿主会 GC，指针指向虚空（§6-Q3）。

> **Q3 已答，本包改判（2026-10-19 实测，不再实施自建指针）**
>
> 内核侧本来就有 `toolResultPruner`，而且已经接线：
>
> - asar 内 6 处引用，模块为 `@deepseek-ai/dsh-compaction-tool-result-pruner`
> - 触发点在 `context-overflow` 分支：`this.ctx.get("toolResultPruner")?.pruneSession(agent.session)`——**压缩之前**先裁工具结果
> - 其自述为「Replay-safe, model-free」，即确定性 head/middle/tail 截断，不花 token
> - 默认配置：`thresholdChars 8192 / headChars 4096 / tailChars 1024`
> - 本插件 `src/tools.ts:1139` 早已在 note 里写明「裁剪由宿主 tool-result-pruner 执行」，只是没主动利用
>
> 结论：插件再自建一套 `result-N` 指针，是**在同一个位置上叠第二套裁剪**，且比内核那套更晚（内核在压缩前跑）。按施工图「先确认官方是否已被使用」的前置条款，本包改为：
>
> 1. **不自建指针**，不引入 schema v2 的指针字段
> 2. 把 `prunableTokens` 的口径与宿主 pruner 对齐说明，避免用户以为插件能替它裁
> 3. 若将来发现内核 pruner 覆盖不到的形态（如 `tool-call` 参数体），再单开一包
>
> 撤销依据：实测优于推演。原方案的收益估算来自 dsh-compaction-instant 的 9.0%，但那是它自己实现了裁剪；我们这侧已由内核提供同一能力，重复实现不会叠加收益。

---

## 4. 分批发布

| 批次 | 版本 | 内容 | 判据 |
|---|---|---|---|
| 第一批 | **0.0.6** | WP0 + WP1 + WP3 + WP4 | 「取候选后被用户消息打断仍能提交」+「status 给出 needTokens」 |
| 第二批 | **0.0.7** | WP2 + WP5 + WP6 + WP7 | 「坏候选签发即标红」+「死锁有逃生口」+「摘要带找回指引」 |
| 第三批 | **0.1.0** | WP8 + WP9 + WP10 | schema 变更，需迁移说明 |

**最小可用版本 = 只有 WP1。** 如果只能做一件事，做 WP1——它解除的是「手动压缩几乎不可用」。
其余都是让这条路更宽、更可读、更省。

---

## 5. 非目标（明确不做）

- **不替换为 LLM-free 引擎**：工具密集场景它完胜，但叙事会话它压不动；且 agent-authored 契约不能丢。
- **不做多段单事务**：内核 `compactRegion` 只收单区间（0.0.3 已量）。
- **不做 token 级改写**（LLMLingua 派）：违反「只留原话」。
- **不做层级摘要树**（Letta 派）：当前是过度设计。
- **不做首条消息硬保护**：理由见 WP6。

---

## 6. 未验证的前提 —— 这几条不查清，上面全是空话

**Q1 · 测试放哪？**
`package.json` 的 `files` 白名单只有 `["dist","LICENSE","NOTICE","check-005.cjs"]`。
`test/` 不进包，但仓库里跑不跑得起来？先看 `scripts/test.cjs` 现有的加载方式，别造第二套。

**Q2 · 内核为什么用整面哈希做候选身份？**
`spanPolicy` 说「只在新真实用户消息失效」是**明确的设计**。我把它当 bug 改，得先读内核
`session` / `surfaceOp` / `shadow` 的实现，确认：候选 seq 不变时，`compactRegion(start,end)`
的语义是否真的稳定？如果内核依赖"面未变"来保证边界不漂移，WP1 就是在拆承重墙。

**Q3 · 会话日志会 GC 吗？**
WP10 的指针化、WP7 的「可按 seq 找回」都押在「日志只增不改」上。
dsh-compaction-instant 的 README 是这么写的，但那是**它的声明**，不是本机实测。
必须自己验：压缩 N 次后，早期 seq 还能不能 read 出来。

**Q4 · prefix cache 到底能不能测？**
Cline 的教训（激进截断击穿缓存）我引用了，但**本机没有 cache hit 率的观测手段**。
`ctx.tokenMeter` 报的是 tokens，不是 cache。如果没有度量，WP9 的「省缓存」就是空话——
只能主张"少写历史"，不能主张"省了多少钱"。

---

## 7. 风险登记

| 风险 | 应对 |
|---|---|
| WP1 拆掉内核承重墙 | 先答 Q2；若内核确实依赖整面稳定，则退为「尾部新增 seq 不使旧候选失效」的更窄判定 |
| 合并候选导致摘要质量下降 | 只在同 classification 且同 stageRefs 内合并；回收率跌破 80% 即回滚 |
| `forceUnlock` 被滥用 | 落审计条目；不改密码（不是安全边界） |
| 分发后才发现缺陷 | 0.0.6 起每版附 `check-*.cjs` 自检脚本，第三方可离线验 |
| 我继续"桩测绿就宣称完成" | WP0 先行；每次交付必须附「回滚后测试变红」的证据 |
