# CC01 · 准入层与官方事务复用

日期：2026-10-07（Asia/Shanghai）
状态：**设计已定，待实现**。全部结论取自本机 0.2.0-rc.2 的 shipped bytes，不取自文档或记忆。
探针：`scripts/probe-cc01-surface.cjs`、`scripts/probe-cc01-engine.cjs`
原始证据：`scripts/out/probe-cc01-surface.json`、`probe-cc01-excerpts.txt`、`probe-cc01-engine.json`、`probe-cc01-engine.txt`

## 0. 结论先行：CC01 的原始假设被实测推翻

CC00 定下「唯一提交路径」的四步事务后，CC01 原计划**按该路径自行实现这笔事务**。

实测推翻。官方 `@deepseek-ai/dsh-compaction-basic` **已经完整实现了这笔事务**，且源码注释指认了唯一受支持的扩展点：

> `summarize()` is the sole subclass customization hook; the replay and durable mutation strategy stays fixed so every pricing decision uses the singleton token meter.
> — `dsh-compaction-basic` L796-798

> Override this sole hook for a template or remote summarizer.
> — 同文件 L893

**因此 CC01 不再实现事务。** 自行实现意味着在内核里造第二个写者，它必须重新推导范围校验、稳定性判据、计价口径与补偿写入——每一处都是与官方漂移的入口。CC01 改为交付：

1. **准入层**：把 Candidate 的精确范围重新核对后再交给官方事务；
2. **幂等层**：operationId / requestHash 台账，从日志重建（A17）；
3. **对账层**：flush 屏障、错误码映射、不确定结果冻结；
4. **摘要接缝**：`summarize()` 覆写，把 Agent 撰写的摘要灌进官方事务。

## 1. 官方已拥有什么（逐条核销 CC01 的六项要求）

| CC01 要求 | 官方归属 | 证据 |
|---|---|---|
| 精确范围 | `selectCompactableRange` / `validateSurfaceRegion` / `prepareCompaction` / `assertSelectedSpanStable` | `prepareCompaction` 逐项比对 `measurement.nodes.slice(startIdx,endIdx+1)` 与 `shadowedSeqs`，不等即 `SurfaceChangedError` |
| 工具配对 | `Session.append` 的 surfaceOp 校验 + `toolPairingBalancedBefore/After` | 两者是 `cutBalance(balanceCache(session), seq, 0\|1)` 的薄封装 |
| 取消 | `signal?.throwIfAborted()` 多切点 | 摘要前、提交后、`compactNow` 全程；映射为 `ManualCompactionError("cancelled")` |
| flush | `options.flush()` 回调 | `compactSurfaceRegion` 内 `if (closed && options.flush !== void 0) await options.flush()` |
| 不确定结果 | 「恰好一次补偿 end」 | 注释原话：*Every later failure makes exactly one `compaction/end` attempt; a failed close deliberately leaves the unmatched start detectable* |
| **幂等** | **无** | 官方全文无 operationId / requestHash。这是 CC01 唯一必须自建的持久语义 |

## 2. 官方事务的内部形态（补齐 CC00 第 7 节）

`compactSurfaceRegion(dependencies, session, start, end, agent, options, signal)` 是模块私有函数，只有三个公开入口，且**两两配对地不对**：

| 入口 | owner | stability | flush |
|---|---|---|---|
| `compactRegion(start, end, agent, signal)` | `"current-turn"` | `"whole-surface"` | **不传** |
| `compactNow(agent, signal, sourceCommandId)` | `null` | `"selected-span"` | 传（`ctx.sessions.flush`） |
| `compactIfNeeded(agent, trigger, signal)`（自动） | 经 `compactRegion` | `"whole-surface"` | 不传 |

两个陷阱：

- `compactNow` 的签名是 **`(agent, signal, sourceCommandId)`**，不是 `(agent, sourceCommandId, signal)`。它整体包在 `agent.runMaintenance()` 内——这正是 "requires an idle agent" 的实现，**工具调用发生在 turn 内，走它必吃 `ManualCompactionError("busy")`**。
- 设计 §6.1 要的组合是 `current-turn` + `selected-span`（「同一工具调用自身新增的日志节点可按已验证规则排除出无关变化判断」），**没有公开方法提供该组合**。

### 2.2 事务本体的实测顺序与 owner 语义

`compactSurfaceRegion` 开头到 `compaction/start` 之间**全部同步**，顺序固定：

```js
if (options.owner === null) signal?.throwIfAborted();
const selection = validateSurfaceRegion(session, start, end);   // 两端必须当前在 surface 上
const entryState = inspectCompactionEntryState(session);
assertCompactionInactive(entryState.unmatchedCompactionStart,
                         entryState.latestEndSeedSeq, "compaction");   // 持久锁
// owner 解析
if (options.owner === null) {
  if (entryState.openTurn !== null) throw new ManualCompactionError("busy", "manual compaction: the session already has an open turn");
  owner = null;
} else {
  if (entryState.openTurn === null) throw new Error("compactRegion: no open turn — automatic compaction events must be enclosed in a turn");
  owner = entryState.openTurn;
}
const startEvent = session.append("compaction/start", lifecycle);
```

三条 CC01 必须自己保证的前置：

1. `start` / `end` 是 **surface node 的 seq**，且此刻都在 `session.surface.nodes` 上（`validateSurfaceRegion` 用 `indexOf`，`-1` 即拒）。
2. 选 `current-turn` 就必须**存在已打开的 turn**；否则事务在写下任何东西之前就抛。
3. 选 `null` 就必须**不存在**已打开的 turn，否则吃 `busy`。**工具调用天然在 turn 内，故 CC01 只有 `current-turn` 一条路。**

`stage` 初值 `"summary"`，在 `assertStable` 之后翻为 `"commit"`——这个划分同时决定了失败时的补偿路径：只要尚未开始提交，就补写一条 `compaction/end`；已经进入提交则不再补，**故意留下可检测的未配对 start**。

### 2.1 稳定性两档的语义

- `assertWholeSurfaceUnchanged`：`meter.measure(session).nodes` 深度全等。任何新 surface 节点都作废。
- `assertSelectedSpanStable`：只要求被选中的 span 仍是「在场的、连续的、等价的、配对的」替换目标。**span 之外新增的节点保持可见且不作废摘要。**

设计 §6.1 明令「不能只要求全局 tailSeq 相等，导致工具永远无法压缩」——这一句指向的正是 `selected-span`。

**已裁定（§10.2）**：实测走 `compactRegion` 成功，Agent 摘要在 `summarize()` 内不产生网络 await，`prepareCompaction` 到 `assertStable` 之间没有可插入新 surface 节点的窗口，`whole-surface` 未被触发。**CC01 走 `compactRegion`，不自造 `selected-span` 路径**——更严的一档既然够用，就不该为宽松再写一条并列实现。

## 3. 摘要接缝：子类覆写

`CompactionEngine extends Service`，构造器 `super(ctx, "compaction")`；官方注释：

> one implementation per context as `ctx.compaction`.
> — `dsh-compaction` L167

设计书 L14 已裁定「**只设一个压缩服务所有者**」。故本功能取以下形态——不是抢占服务，是设计指定的形态：

```js
class ForgeCompactionEngine extends BasicCompactionEngine {
  // 唯一覆写点。有本会话待消费的 Agent 摘要 → 采用；否则回落 super.summarize()
  async summarize(input, agent, signal) { … }
}
```

子类继承全部事务行为（范围校验、配对、补偿 end、计价），漂移面被限制在 `summarize` 一个方法内。锻造预设把 `compaction` 指向本类，不与 `dsh-compaction-basic` 同时注册。

`regionDependencies()` 另有一处值得记录：它是**动态派发**的（`_registerAutomaticCompaction` 注释：*`compactIfNeeded` stays dynamically dispatched so subclass overrides are honored at event time*），所以子类覆写在自动压缩路径上也生效。

## 4. flush 契约

`SessionStore.flush(session)` 是**唯一 flush 入口**（注释原话 "THE flush entry point"），且：

> @returns whether at least one durability listener participated, after every listener has settled successfully.

由此得到一条硬规则，直接对应设计 §6.1 第 5 步「确认持久化后才返回 committed」：

| `flush()` 返回 | 含义 | CC01 动作 |
|---|---|---|
| `true` | 至少一个持久化监听者参与并全部成功 | 允许返回 `committed` |
| `false` | **没有任何持久化监听者** → 事件仅在内存 | **不得返回 committed**；报 `NEEDS_RECONCILIATION` |

`compactRegion` 不传 flush，所以走它之后 **CC01 必须自己补屏障**。`compactNow` 已内建屏障，抛 `ManualCompactionError("persistence")`。

## 5. 错误码映射（设计 §7.1 ↔ 官方闭集）

**先纠正一版草稿**：本表原先假定官方 `ManualCompactionError` 闭集可达。实测证伪——`compactSurfaceRegion` 收尾处两条分支不对称：

```js
if (failure !== undefined) {
  if (options.owner === null) throwManualFailure(failure);  // 包成 ManualCompactionError("commit"|"changed"|"summary")
  throw failure.error;                                      // 原样抛出，不做任何包装
}
```

`throwManualFailure` 与六个错误码**只服务 owner === null 的手动路径**（即 `/compact`）。CC01 按 §2.2 只能走 `current-turn`，**拿到的是裸错误**：`SurfaceChangedError`、`Error("compactRegion: no open turn …")`、`Error("compactRegion: start seq N not found in surface")`、flush 失败则完全没有包装（`compactRegion` 根本不传 flush）。

```js
if (flushFailure !== undefined) throw new ManualCompactionError("persistence", …);
```

这一行同样在 `owner === null` 语义之外才自然——CC01 补屏障时**必须自己**把 flush 失败转成 `NEEDS_RECONCILIATION`，内核不会替它转。

因此 CC01 的错误分类器吃的是**混合来源**，不能只 switch 官方码：

| 来源 | 形态 | 设计码 |
|---|---|---|
| CC01 准入层 | 自产（保护集合、代际、快照过期、预算） | `PROTECTED_RANGE` / `EVIDENCE_STALE` / `STALE_SNAPSHOT` / `BUDGET_EXCEEDED` |
| 官方 `validateSurfaceRegion` | `Error("compactRegion: start seq N not found in surface")` | `INVALID_SPAN` |
| 官方 `assertCompactionInactive` | 未配对 start | 不改状态，报并发压缩进行中 |
| 官方 `Error("compactRegion: no open turn …")` | 调用姿势错误 | `UNSUPPORTED_HOST`（属实现缺陷，不该可恢复） |
| 官方 `SurfaceChangedError` | span 在摘要期间失效 | `STALE_SNAPSHOT` |
| CC01 补的 flush 屏障 | `flush()` 抛错或返回 `false` | `NEEDS_RECONCILIATION` |
| 取消 | `signal.throwIfAborted()` | `CANCELLED` |
| 摘要未变小 | `summarize()` 自产 | `NO_GAIN` |

作为参考，官方对手动路径的分类（`expectedFailure` 已按 `assertNever` 穷举，仅用于 `/compact` 共存时的解读，不是 CC01 的输入）：

| 官方码 | 设计码 | 备注 |
|---|---|---|
| `busy` | （无对应） | 并发压缩或 agent 非空闲；返回可重试提示，不改状态 |
| `cancelled` | `CANCELLED` | 提交前取消应为零写 |
| `changed` | `STALE_SNAPSHOT` | 现象是 span 失效，根因是快照过期 |
| `summary` | `NO_GAIN` | 摘要未能变小 |
| `commit` | `NEEDS_RECONCILIATION` | 官方明说「部分历史可能已改变」 |
| `persistence` | `NEEDS_RECONCILIATION` | 事务已提交但未落盘 |

设计独有的 `PROTECTED_RANGE`、`INVALID_SPAN`、`EVIDENCE_STALE`、`BUDGET_EXCEEDED`、`ENGINE_UNAVAILABLE`、`UNSUPPORTED_HOST` 由 CC01 的准入层在调用官方事务**之前**产生——即准入层拒绝时根本不应触达引擎，这同时满足 A02「第一条持久化写入前拒绝，无孤立 summary 或损坏日志」。

## 6. CC01 模块划分（拟定）

```
src/compaction/
  engine.ts        ForgeCompactionEngine —— 唯一覆写 summarize()
  admission.ts     Candidate 复核：sourceSeqs 与当前 surface 切片逐项相等；边界存在；
                   保护集合；输入代际；任务/焦点/绑定修订；取消信号
  idempotence.ts   operationId × requestHash 台账；从日志重建；同 ID 同请求回放回执，
                   同 ID 异请求拒绝
  receipt.ts       CompressionReceipt 组装；flush 屏障结论；NEEDS_RECONCILIATION 冻结
  errors.ts        设计错误码 ↔ 官方闭集映射
```

## 7. 未决与风险

1. ~~`stability` 的最终选择~~ **已裁定**：走 `compactRegion`（§10.2）。
2. **锁的归属**：官方 `assertNoActiveCompaction` 检查未配对 `compaction/start`。CC01 的准入层不得在官方事务之间再叠一层锁，否则并发语义双份。
3. **服务接管的影响面**：锻造预设改为加载本类后，官方 `/compact`、自动压力压缩、溢出恢复全部经本子类。需在 CC06（既有压缩冲突治理）复核与 `dsh-command-compact` 的共存。
4. ~~A17 的边界~~ **已解除**：`rawOutput` 实测落在 `compaction/summary` 持久事件上（§10.7），台账据此可从日志重建。
5. ~~验证环境~~ **已解除**（见 §9、§10）。
6. **新增：system 头排除**（§10.5）必须进准入层的候选范围计算，否则失败路径会留下孤立 `compaction/summary`。这条不是风险而是已实测的硬约束，列此以确认它被实现。

## 8. 验收用例映射

| 用例 | CC01 的落点 |
|---|---|
| A01 单块压缩并保存重启 | 官方事务 + CC01 补 flush 屏障；重启后走官方编解码与 `deriveMessages` 复核 |
| A02 重复/过期/交叉范围 | 准入层在触达引擎前拒绝；断言日志无孤立 `compaction/summary` |
| A03 并行工具、空结果、未结束调用 | 交给官方 `surfaceOp` 校验与 `toolPairingBalanced*`；CC01 只负责在候选选择阶段排除 |
| A04 每个 append/flush 位置故障 | 官方「恰好一次补偿 end」+ CC00 已证的失败前缀全可恢复；CC01 补 flush 失败分支 |
| A05 重复 operationId、取消、新输入 | **CC01 自建的幂等层**；提交前取消须零写 |
| A17 重启、删索引、用户删会话 | 台账从日志重建；被删会话不进索引 |

## 9. 离线验证夹具（装配链已实测）

探针 `scripts/probe-cc01-harness.cjs` 逐步试探装配，**18/19 步通过**（唯一失败项 `ctx.start()` 本身即结论，见下）。真实装配链：

```js
const ctx = new Context();                                  // cordis 4.0.4
await ctx.plugin(SessionStore);                             // → sessions
await ctx.plugin(SessionProjectionRegistry);                // → sessionProjections
await ctx.plugin(TokenMeter);                               // → tokenMeter（inject: sessionProjections）
await ctx.plugin(ForgeCompactionEngine);                    // → compaction（inject: tokenMeter, sessions）
```

四条实测结论：

1. **cordis 4 的 `Context` 没有 `ctx.start()`。** 插件由 `inject` 满足后自行激活。
2. **`ctx.plugin()` resolve 不等于服务已注册。** 依赖未满足的插件静默停在 pending：`TokenMeter` 报 "plugged" 而 `ctx.get('tokenMeter')` 是 `MISSING`。判断激活必须查 `ctx.get(name)`，不能看 plugin 调用是否返回。
3. **依赖链**：`sessionProjections` → `tokenMeter` → `compaction`。少装 `dsh-session-projection` 时 `tokenMeter` 永久缺失，现象与"包名写错"完全一样。
4. **`llm` 门控可由子类解除。** 官方 `BasicCompactionEngine.inject = ["llm","tokenMeter","sessions"]`，故原样装配时 `compaction` 始终 `MISSING`。覆写 `summarize()` 后不再需要 LLM，子类声明 `static inject = ["tokenMeter","sessions"]` 即可——**这也说明"覆写 summarize 即可离线验证"不是猜测，装配层已经证实。**

~~尚未验证（留给实现阶段）：`SessionStore.create` 的签名、`Session` 能否由 store 正常接管并支持 `ctx.sessions.flush(session)`、以及合成 agent 对象除 `session` 外还需哪些字段。~~ **三项均已验证，见 §10。**

## 10. 实跑官方事务：实测结果

探针 `scripts/probe-cc01-commit.cjs`，**24/24 步通过**，报告 `scripts/out/probe-cc01-commit.json`。
一次性回答了 CC01 此前只能推理的四个问题。

### 10.1 A01 基线：事务提交成功

```
span    {start:3, end:4}（跳过 surface 头部的 system/message）
result  shadowedRange{3,4}  shadowedSeqs[3,4]  shadowedTokenCount 834  endSeq 9
events  6:compaction/start → 7:compaction/summary → 8:user/message → 9:compaction/end
flush   {returned: true, listenerCalls: 1}
```

四步序列与 CC00 §7 的预测**逐字一致**，`user/message` 的 `surfaceOp` 就是三键方言 `{op:"replace", startSeq:3, endSeq:4}`。

### 10.2 Q1 — `whole-surface` 稳定性在 turn 内成立（原 §2.1 待裁定项，已裁定）

走 `compactRegion`（`current-turn` + `whole-surface`）**成功后未被稳定性判据作废**。原因与推理一致：Agent 撰写的摘要在 `summarize()` 中不产生网络 await，`prepareCompaction` 到 `assertStable` 之间没有可插入新 surface 节点的窗口。

**结论：CC01 走 `compactRegion`，不自造 `selected-span` 路径。** `whole-surface` 更严，取更严的一档。

### 10.3 Q2 — flush 屏障的 `false` 分支是真的（原 §4 判据，已证实）

```
无手动监听者的干净 Context → flush() 返回 false
有监听者                  → flush() 返回 true（listenerCalls: 1）
```

**探针陷阱（已修）**：`ctx.on` 是 **context 级**注册，不是会话级。首轮把"无监听者"一格与有监听者的用例放在同一个 Context 里，测出的 `true` 完全是探针自身泄漏所致。要证 `false` 必须另起 Context。

### 10.4 Q3 — 取消零写只能由准入层达成（原 §8 A05 落点，已证实）

`compactSurfaceRegion` 开头那行只在 `owner === null` 时执行：

```js
if (options.owner === null) signal?.throwIfAborted();
```

`current-turn` 路径**完全不预检信号**，只把它转发进 `summarize()`。两格实测对照：

| 路径 | 结果 |
|---|---|
| 直接调 `compactRegion`（已 abort） | 写入 `compaction/start` + `compaction/end`，`pairClosed:true`、`replacementWritten:false` |
| **CC01 准入层先 `signal.throwIfAborted()`** | `seqBefore:6 → seqAfter:6`，`newEvents: []` — **零写** |

内核对齐行为本身是**正确的**：它留下 `error` 字段配对的 start/end，日志自洽可恢复，不是损坏。但它不是零写。**A05「提交前取消零写」因此是 CC01 准入层的硬职责，不是引擎的。**

### 10.5 新硬约束：system 头不可被压缩替换

首轮（含 system 节点）实测被拒：

> `surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node`

**且失败时序列是 `start → summary → end`——`compaction/summary` 已落盘而替换未发生，正是 A02 明令禁止的「孤立 summary」。**

官方 `selectCompactableRange` 早已规避：

```js
const firstIdx = systemHead(session, surfaceNodes[0]) === void 0 ? 0 : 1;
```

**CC01 准入层必须照做：当 surface 首节点是 `system/message` 时，候选范围起点从索引 1 开始。**

### 10.6 重启与格式复核（A01 要求）

| 项 | 结果 |
|---|---|
| checkpoint 身份 | `isCheckpoint:true`、`kind:"compact-checkpoint"`、`compactionIdMatchesStart:true`（与 `compaction/start` 的 id 逐字相等） |
| `deriveMessages` | `system,user,user`（原文被遮蔽，checkpoint 与尾部保留） |
| 官方编解码 | 10 条事件全部 `encodeEvent` 通过 + `assertReleasedV4Relationships` 接受 |
| **重启播种** | `{messages:3, summaryVisible:true, originalsHidden:true, tailVisible:true}` |

### 10.7 §7.4 的 A17 载体已确证

`compaction/summary` 事件的 `dataKeys` 实测为：

```
["compactionId","summary","rawOutput","shadowedRange","shadowedSeqs",
 "shadowedTokenCount","provider","model","maxTokens","usage"]
```

**`rawOutput` 确实落在持久事件上。** 故 operationId / requestHash 台账搭 `rawOutput` 承载，可从日志重建——设计 §6.3「回执从已验证的日志元数据重建，索引只是缓存」由此可满足，无需自定义事件类型。

### 10.8 子类装配确证

`ForgeCompactionEngine extends BasicCompactionEngine`，仅声明 `static inject = ['tokenMeter','sessions']` 并覆写 `summarize()`，即被 cordis 正常激活为 `compaction` 服务（`compaction=ok`）。**`llm` 依赖确由覆写解除**，离线夹具无需 provider 即可跑通全事务。

## 11. 实现落地与实现级证据

模块已按 §6 划分写出，`tsc` 与 `tsup` 均通过，并由**构建产物**（`dist/index.js`，即预设真正挂载的那份）在真实 0.2.0-rc.2 上跑通。

| 文件 | 职责 |
|---|---|
| `src/compaction/errors.ts` | 设计错误码闭集 + 官方**混合来源**分类器 |
| `src/compaction/admission.ts` | 候选复核：逐项相等、system 头排除、配对守卫、取消预检 |
| `src/compaction/idempotence.ts` | operationId × requestHash 台账，搭 `rawOutput` 从日志重建 |
| `src/compaction/engine.ts` | `ForgeCompactionEngine`，唯一覆写 `summarize()` |
| `src/compaction/transaction.ts` | 提交编排 + flush 屏障 + 回执 |
| `src/index.ts` | 默认导出插件类，由预设挂在官方后端的位置上 |

探针 `scripts/probe-cc01-implement.cjs`（**5/5 步 + 全部用例通过**，报告 `scripts/out/probe-cc01-implement.json`）：

| 用例 | 实测 |
|---|---|
| A01 提交 | `status:committed`、`durability:confirmed`、`shadowedRange{3,4}` |
| A01 重放 | 同 operationId 同请求 → `compactionId` 相同、**`seqUnchangedOnReplay:true`**（零写） |
| A05 取消 | `CANCELLED`、`seqBefore 6 → seqAfter 6`、`newEvents:[]` |
| A02 过期候选 | `STALE_SNAPSHOT` / `refresh-candidates`、零写 |
| A02 system 头 | `PROTECTED_RANGE`、零写、**`orphanSummary:false`** |
| A05 冲突 | 同 ID 异请求 → `OPERATION_CONFLICT`、日志未动 |
| A17 台账 | 仅凭事件重建出 `replay`，`payloadMatchesEncoder:true` |
| A03 工具配对 | 同一表面 `[2,3,4,6]`（`tool/call` 不在表面、`tool/result` 在）：完整跨度放行（start=3），从 result 起切 **`INVALID_SPAN`「the span would split a tool call from its result」** |
| A04 flush 抛错 / 返回 false | 均 `needs-reconciliation` + `durability:unconfirmed`，而四步事务其实已落盘 |

### 11.4 A04 逐位故障扫描

在实例上包裹 `session.append`，于第 N 次调用注入抛错，每位都走完整提交并用官方路径复核可恢复性：

| N | 注入点 | 实际写入 | 状态 | 悬空 start | 重播种 |
|---|---|---|---|---|---|
| 1 | `compaction/start` | `[]` | needs-reconciliation | 否 | 4 条 |
| 2 | `compaction/summary` | `start, end` | needs-reconciliation | 否 | 4 条 |
| 3 | 替换 `user/message` | `start, summary, end` | needs-reconciliation | 否 | 4 条 |
| 4 | `compaction/end` | `start, summary, user/message` | needs-reconciliation | **是** | 3 条 |
| 5 | 对照（事务只有 4 次追加） | 全四步 | **committed** | 否 | 3 条 |

四条结论：

1. **每一位都可恢复**：`deriveMessages` 与按 `new Session(id, events, header)` 重播种全部成功。**"没崩"不算可恢复，"能重新读出来"才算。**
2. **没有任何一位谎报 `committed`**，也没有任何一位声称"已回滚"。
3. **N=4 留下的悬空 `compaction/start` 是内核的既定行为**（注释原话 *a failed close deliberately leaves the unmatched start detectable*），回执如实报 `needs-reconciliation`。此时替换**已经生效**（重播种 3 条），确属部分状态。
4. **N=3 会出现孤立 `compaction/summary`。** 这与 §10.5 的 system 头情形不同：后者由准入层提前拦下，**前者在原理上无法预防**——summary 与替换是两次追加，中间失败不可避免。可依赖的只是它**可检测且不生效**：配对 end 带 `error` 字段，`deriveMessages` 仍返回全部 4 条原文。
5. **N=1 时日志原封不动**：`compaction/start` 失败后，补偿 `end` 也写不成（无配对 start 会被 surface 校验拒绝），于是零写。

### 11.1 探针抓到的两处缺陷（已修）

这两条是"设计已证"与"实现已证"的差距的实证，留此以免重犯：

1. **取消被降级成未知错误。** `signal.throwIfAborted()` 抛出的是 **abort 的 reason 本身**，可以是任意值；而 `isAbortError` 按 `error.name === 'AbortError'` 判定，于是传 `new Error(...)` 作 reason 时取消会原样抛出、不带错误码。**修法：优先采信 `signal.aborted` 这一事实，而不是猜抛出物的名字。** 两条路径（准入、引擎）都要改。
2. **冲突码借用 `STALE_SNAPSHOT` 会给出误导性建议。** 该码的 `nextAction` 是 `refresh-candidates`，但冲突的真因是 operationId 复用、候选本身完全有效，这条建议会把 Agent 引向一次无用的重选。故比照 `BUSY` 的先例新增 `OPERATION_CONFLICT`——**错误码不是分类游戏，它的 `nextAction` 是对 Agent 的行动指令。**

### 11.2 打包缺口（交付前必须补）

1. **`dist/index.d.ts` 没有产出。** `tsconfig.json` 的 `noEmit: true` 压掉了 `tsc --emitDeclarationOnly`，而 `package.json` 的 `types` 指向该文件。当前 `npm run build` 报成功却少一个声明文件——又一处"绿灯骗人"。
2. **`cordis.patch.yml` 不存在。** `package.json` 的 `files` 与 `dsh.bundle.patch` 都指向它，用于把预设的 `compaction` 服务指向本包。属 CC06 的接线工作，但字段悬空本身就是缺陷。

### 11.3 类型检查的边界（重要）

本机宿主**不携带官方 `.d.ts`**：`sync-seam-types.cjs` 实测 `lib/types/` 下只有 `.js`，而 `package.json` 仍声明 `types` 指向它们。故 `src/seam.d.ts` 是**取自实测的自撰结构桩**，`tsc` 只能证明本包内部自洽，**证明不了宿主认这些名字**。真正的验证只有探针。桩文件头部已写明这一点。
