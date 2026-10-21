# 施工图：压缩管线六项优化（forge-context v0.0.3）

> 立图依据：读完全部 27 个源文件（6956 行）+ 对照 Claude Code 三层压缩架构与 opencode Epic #4102 的公开问题清单。
> 本图只覆盖 `C:\Users\szou5\Desktop\code\work\dsh-forge-context`，不碰内核 app.asar。

## 0. 交付边界与总验收

| 项 | 约定 |
|---|---|
| 版本 | `0.0.2` → `0.0.3` |
| 改动面 | 仅 `src/**` 与重建后的 `dist/**` |
| 生效 | 宿主插件，**重启 App** 后加载（热重载不覆盖宿主半） |
| 每包硬验收 | `npm run typecheck` 零错 + `npm run build` 成功 + `dist/index.js` 内可检索到本包新增标识符 |
| 回退 | 每个 WP 是独立 project_forge 节点，出问题用 `Rollback` 按节点回退；WP6 需保留旧语义兼容 |

## WP1 压后回填热上下文 —— 收益最高

**现状**：`src/exchange-cleanup.ts:33-35` 在压缩事务确认后，只把那次 compact 调用+结果替换成一段

> 「上下文整理已确认；operationId：…。摘要已在上下文中」

**问题**：压缩把工作记忆清零，agent 必须重新 ReadCode/GetProject 才能继续，重新取回的代价常高于压缩本身节省的 token。

**改动点**
1. `src/exchange-cleanup.ts`：把回填文本从「一行回执」升级为「回执 + 热上下文块」
2. 新模块 `src/post-compact-rehydrate.ts`：纯函数 `buildRehydrateBlock(input)`，输入全部取自**已经存在**的事实源，禁止新增模型调用：
   - 本任务名下已提交的变动节点文件路径（`store.tasks` + `autoRefs` 同源，去重后最多 5 个）
   - 当前任务的 `criteria`（验收条件）与 `nextAction`（若摘要带）
   - 最近 pins（`PinStore`）
3. 预算：块体上限 `REHYDRATE_MAX_CHARS = 2048`，超限按「文件 > 验收条件 > pins」优先级截断

**验收断言**
- `buildRehydrateBlock` 纯函数单测：无任务时返回空串；有 7 个文件时只取 5；总长 > 2048 时按优先级截断
- 端到端：压缩成功后，新节点文本包含 `## 压后热上下文` 且其中文件路径全部真实存在于工作区

**实施记录（2026-10-19）**：typecheck 零错；build 成功；纯函数探针 7/7 PASS（空输入→空串、7 文件→5 条且保留最新、头部、2048 硬上限、pins 先丢、task 可独立成块）。**偏差**：criteria/nextAction 存于引擎侧 DB，宿主半不可达，任务线索改从会话自身的 `UpdateTodos add` 文本与 `EditCode.todo` 参数收集（同为已存在事实源）。中文字面量在 dist 内以 esbuild ascii 转义（`\u538B…`）存在，运行时等价。端到端验证待宿主重启后的下一次真实压缩。

**风险**：回填块本身会被计入上下文；若预算失控会与压缩目标冲突 → 硬上限 + 优先级排序

## WP2 prune 与 NO_GAIN 联动

**现状**：`src/summary.ts:40-41` 的 `MIN_GAIN_RATIO=0.15` / `MIN_GAIN_TOKENS=256` 是硬门；`estimateGain`（`:476-486`）只算摘要置换收益，**完全不知道工具结果可裁**。工具结果裁剪由另一个官方插件（`tool-result-pruner`）独立完成，两者互不知情。

**问题**：agent 看到 `NO_GAIN` 只会「换更窄的 span」（`errors.ts:125,187` 的 `narrow-range`），而真正的大头常常是候选里那坨工具输出。

**改动点**
1. `src/tools.ts` 的 `gain` 输出增加 `prunableTokens`：候选内工具结果节点按 `heuristicTokens` 求和
2. `estimateGain` 增加可选形参 `prunableTokens`，`reclaimed` 计算改为 `spanTokens - summaryTokens`，但返回体新增 `netIfPruned`，并在 `NO_GAIN` 的 message 里追加一句「其中约 X tokens 属可裁工具结果」
3. `errors.ts` 的 `NO_GAIN` 建议动作由单一 `narrow-range` 改为 `narrow-range`（保持）+ message 内提示先裁剪

**验收断言**
- 构造含工具结果的候选，`gain.prunableTokens > 0`
- 纯文本候选 `prunableTokens === 0`
- `NO_GAIN` 文案在 prunable>0 时含「可裁」二字

**风险**：低。只增字段与文案，不改闸门阈值。

## WP3 tail window 按 API round 分组有界

**现状**：`src/state/protection.ts:146-176`。窗口从最后 8 个节点起，**逐节点向前回溯**直到找到 tool-pairing 平衡切点；找不到就一路退到 `i=0`（今日已修「throw 时立即停住」，但「返回 false 时仍可一路退到 0」未变）。

**改动点**
1. 新增 `src/state/rounds.ts`：`groupByRound(session, surface)` —— 实施时**否决了 message.id 判据**（dsh-session 0.2.0-rc.2 事件无实证的 message 标识字段，只有 `source.{kind,provider,model,callId}`），改用：模型回复（`assistant/message` 且 `source.kind==='model'`）开新 round；用户消息仅在当前 round 已有回复时另起；其余类型留在当前 round。语义 = 一次 API 交换一个 round（工具循环有界）
2. `protection.ts` 的 tail window：round 起点作为回溯**下限**（floor）——找不到平衡切点时停在 round 边界而非 index 0；round 边界天然落在提示/回复上，不在工具交换中途，本身就是干净切点。`tailRounds` 默认 2
3. 保留「窗口内若是未闭合交换，则整窗标 open-tool-exchange」的现有语义；`unpairable-surface` 仅在 floor=0（整段不可切）时报告

**实施记录（2026-10-19）**：typecheck 零错；build 184.23 KB；dist 内 `tailRoundStart`/`groupByRound`/`tailRounds`/`hitFloor` 均可检索。语义探针（照实测 surface 形状：user/message、assistant/message、tool/result）输出 rounds=`0,1,2,3|4,5|6|7`、tail(2)=6、tail(9)=0，PROBE PASS。

**验收断言**
- 单测：给定跨越 5 个 round 的节点序列，K=2 时窗口恰为最后 2 个 round
- 回归：`unpairable-surface` 场景下窗口不再等于全长（用现有 fixture 复跑）

**风险**：中。窗口变大可能压低可压区间 → 用「不得劣于现有 windowStart」的守卫：取两法（round 分组 / 逐节点回溯）**较大者**，即窗口不会比现在更小

## WP4 摘要 prompt-too-long 重试

**现状**：`src/compaction/engine.ts:59` 强制 `auto:false`；`compactionRetries` 是**同一 span 重试**，不是「缩窄摘要输入」。

**问题**：摘要请求本身超模型窗口时只能失败一次再失败。

**改动点**
1. `src/compaction/engine.ts`：在 `summarize` 路径捕获 prompt-too-long 类错误（按 `errors.ts` 既有 message matcher 风格），最多重试 3 次
2. 每次重试从**头部丢弃最老的 round**（复用 WP3 的 `groupByRound`），保留尾部
3. 三次仍失败 → 抛既有 `ForgeContextError('BUDGET_EXCEEDED', …, { nextAction: 'narrow-range' })`

**验收断言**
- 桩测试：第 1 次返回 PTL 错误、第 2 次成功 → 总调用 2 次且成功
- 连续 3 次 PTL → 抛 BUDGET_EXCEEDED，`nextAction === 'narrow-range'`

**实施记录（2026-10-19）**：typecheck 零错；build 成功；桩测 9/9 PASS（PTL 一次后成功 attempts=2、三连 PTL→budget、不可缩窄→不浪费重试、非 PTL 原样重抛、丢最老 1 轮语义、仅 1 轮→null、record.events 可缩窄、乱形状→null、marker 大小写不敏感）。**设计偏差**：authored 路径零模型调用，PTL 仅存在于手动 `/compact` 的 `super.summarize`；seam 将 input 类型声明为 `unknown`，故不直接缩窄，而是形状守卫——输入被认成事件数组（含 events/nodes/messages 包装）才用 `classifyRoundRole`（与 WP3 同源）丢最老 round 重试，认不出立即以 `BUDGET_EXCEEDED + narrow-range` 结束。marker 清单收敛于模块头部，扩展只改一处。

**风险**：中。依赖错误文本识别（最不稳信号）→ 必须 `name`/`code` 优先，文本兜底，与 `errors.ts:119-123` 现有纪律一致

## WP5 摘要覆盖校验

**现状**：`src/summary.ts:315` 只做「反伪造」——`origin=user` 的 `sourceRefs` 必须真是用户节点。**不检查覆盖率**：候选里有 5 条实质用户消息，摘要只提 1 条也通过。

**改动点**
1. 复用 `src/history/users.ts:54` 的 `MIN_SUBSTANTIVE_USER_CHARS = 8`（"继续"这类不算）
2. 新增校验：候选内实质用户消息集合 `U`，摘要中 `origin=user` 的 `sourceRefs` 并集 `C`，要求 `C ⊇ U`，**或** agent 在新增可选字段 `droppedUserSeqs: number[]` 里显式声明丢弃理由
3. 不满足 → `INVALID_SUMMARY`（不占失败预算，见 `auto-tidy.ts:39` 零写拒绝集）

**验收断言**
- 候选含 3 条实质用户消息、摘要只引 1 条且未声明丢弃 → 拒绝，错误码 INVALID_SUMMARY
- 同上但 `droppedUserSeqs` 声明了另 2 条 → 通过
- 候选只含「继续」这类短句时 `U` 为空 → 不额外要求（现有 `userOriginRequired=false` 语义保持）

**风险**：中高。可能把「合法的概括」误判为漏覆盖 → 必须保留 `droppedUserSeqs` 逃生口，并纳入零写拒绝集

**实施记录（2026-10-19）**：typecheck 零错；build 成功；桩测 5/5 PASS（漏覆盖被拒且映射 INVALID_SUMMARY、声明丢弃通过、空 U 不额外要求、乱丢声明双拒、substantive 缺省不闸门）。refusals 走既有 `throwIfRefused` → `INVALID_SUMMARY + revise-summary`，天然在 `ZERO_WRITE_REFUSALS` 零写拒绝集内，不占失败预算。继承条目 ref 指向上级 span 的 user seq，不在本候选 `substantive` 集合内，覆盖计数天然排除——与 R3-1「继承按上级账本校验」不冲突。

## WP6 跨保护段（seq 集合）提交

**现状**：`src/tools.ts:283-300` 的 `listCandidates` 只产出 **contiguous runs**——中间有一个 pin/memo 就把长历史切成两段，需要两次事务。

**改动点**
1. 新增 `candidates` 输出字段 `splitBy: ProtectionReason[]`，说明该 run 因何被截断
2. `compact` 新增可选 `seqSets: number[][]`（多段一次提交），与现有 `sourceSeqs` 互斥；不传时行为**完全不变**
3. 事务层 `src/compaction/transaction.ts` 支持多段遮蔽（逐段 `surfaceOp.replace`，同一 compactionId）

**验收断言**
- 不传 `seqSets` 时既有 40 个压缩测试全绿（向后兼容硬指标）
- 传两段（中间夹 1 个 pinned 节点）→ 一次事务产生 2 段遮蔽，pinned 节点仍在 surface
- `splitBy` 正确报出截断原因

**风险**：最高。改的是提交语义 → **必须默认关闭**，且回退口径明确（删 `seqSets` 分支即恢复）

**改判（2026-10-19，测量结论非猜测）**：
- 第 1 点（`splitBy`）**已存在**：`SpanCandidate.protectionReasons` 就是它（tools.ts "Why the run stops where it stops"），不再重复加字段。
- 第 2/3 点（`seqSets` 多段单事务）**被内核 API 阻断**：`compactRegion(start: number, end: number, agent, signal)`（seam.d.ts:231，CC01 §2.2 实测）只收**单个连续区间**；`compactionId` 来自内核 `compaction/start` 事件、每次调用恰好一个。插件层自做多段遮蔽（绕开官方事务用 `session.append` surfaceOp）会失去内核校验、账本、继承约束恢复与 NO_GAIN 记忆——与本插件"官方事务或什么都不做"的架构原则冲突，不做。
- 实际收益已由 `compact_batch` 覆盖：长历史被 pin 切开时，多候选一次调用顺序提交（多事务、各自摘要），本次整理实测 6 段一次调用全部 committed。
- 内核侧悬案：若 `compactRegion` 将来支持非连续 seq 或多 region，`seqSets` 可在本插件重启后重新评估。

## 执行顺序与理由

```
WP2（最低风险，纯增量）→ WP3（修复已知死锁根因）→ WP1（收益最大）
→ WP4（错误恢复）→ WP5（质量门）→ WP6（语义变更，最后做）
```

理由：先把「只增字段」的 WP2 落在健康基座上，再动保护语义（WP3），确保后续 WP1 的回填块不会被自己的保护规则挡住。

## 全局回退口径

- 每个 WP 完成后单独打节点；回退用 `project_forge Rollback` + 节点 id
- WP3/WP6 若线上出现「候选变少」或「pinned 被吞」，立即回退该 WP，不影响其余
- 全部完成后再升版本号与打包，避免半成品进 tgz
