# 构建清单 · 跨模式上下文整理与现场反馈修复

> 当前发布口径：**0.0.9（内部 tgz）**。下方 0.0.8 及更早段落是历史记录；其中的“11/11 全绿、112/112、distHash 3a6e7eca”只代表当时快照，不是 0.0.9 的验收结论。

## 0.0.9 发布收口 · 2026-10-21

- 统一版本：`package.json` / `package-lock.json` / README / SHARE / check 均为 `0.0.9`；旧 `SHARE-0.0.6.md` 保留为历史。
- 修复 transaction attempt 归属：按 `compaction/start` 的 `compactionId` 识别本次写入，`start+end(error)` 且无 summary 记 `rejected`，不再误报 `needs-reconciliation`。
- 修复空 hex64 探针、`spanPolicy` 的 `userAdmissionSeq`、auto-tidy 连续拒绝计数、附件 `present/verified` 语义、BlueprintVault commit TOCTOU、superseded 校验范围。
- 新增 `tests/transaction-attribution.cjs` 与 `tests/release-fixes.cjs`，并接入 Electron 真跑套件。
- 验证：`npm run typecheck` 通过；Electron 内核套件 **87 pass / 0 fail / 0 skipped**；`verify-dist.cjs` **55/55**；`check.cjs` **16 项全 PASS**；`verify-deployment.cjs` **114/114**；`npm pack --dry-run` **50 entries / 421,821 bytes**。
- 实际打包：`dsh-external-dsh-forge-context-0.0.9.tgz`，50 entries / 421,821 bytes / SHA-256 `bdc3fe779af41febe2dd8eeed066520f87e6c4188aa2d2d72460b961cc30e9eb`；解包目录运行 `check.cjs` 16 项 PASS，`verify-dist.cjs` 55/55。
- 发布边界：内部 tgz；未执行 `npm publish`。宿主需 `dsh-project-forge >= 0.4.1-local.5`（支持 `supersededOpenIssues`）。

## 本轮 · 0.0.8 二轮审计修复四项（Nova 第二轮：机制内部取舍盲区）· 2026-10-21

外部审计第二轮盯机制内部，两条核心成立：**①排序与落盘无缓存位置意识**——候选排序纯体积（`rank(b)-rank(a)`），batch 落盘按 items 原序；先压头部段断其后全部前缀，达标即停时可能留下"头部老前缀已断、尾部低密度段未压"的最差组合。**②继承无 GC**——requirements/hardTokens 跨代只进不出（merge 仅 JSON 文本级去重，挡不住文本漂移），旧检查点的死路径与被推翻的互斥需求代代相传。审计中不成立的半条：hostMeasurement 是批次级 TokenMeter 读数差（一次 before/after），不是每段发真实请求——"逐段复测 I/O 雪崩"言过其实；但顺序问题真实存在。修复四项：

- **候选排序尾部偏好**（`tools.ts`）：rank 同分时 tail seq 大者优先（tie-break，不打翻体积主序）——先压靠后的段，KV 前缀从头部保住更多。
- **batch 落盘序 tail-first**（`tools.ts`）：执行序按 span 尾 seq 降序（`commitOrder`），中断留下的半成品对前缀最友好；回执 outcomes 仍按 items 原序物化（`outcomesByIdex` → 排序还原），消费方无感。
- **hardTokens path 存活探针**（`summary.ts` + `tools.ts`）：`pathLiveness` 与 `hex64Liveness` 同构——span 文本抽 path 令牌，`diskPath` 映射不到本地盘（URL/代码内引用）保留不猜死活，映射到本地盘且 stat 失败判死滤出；version/constant 不探（值非引用）。双探针各自独立，缺省不过滤保持 0.0.7 行为。
- **supersededRequirements 淘汰通道**（`summary.ts` + `tools.ts` + host-glue）：droppedReasons 同构的声明性退役——值指上级块验证过的 user seq（`inheritedUserSeqs` 同源，R3-1 锚点），merge 前经 `filterSuperseded` 纯函数剔除命中继承条目；非法声明（越界/当前 span seq/无继承）整笔拒。防"方案A vs 方案B"互斥需求代代相传。schema 同步（`host-tools.cjs` 第四字段，pc3ne #20），契约测试自动覆盖。

验证面：`tsc` 零错；tsup 70ms；**11/11 套件全绿**（新 `tests/superseded-requirements.test.cjs` 4/4：剔除精确性/空集短路、合法值通过、越界与当前 span seq 拒、无继承拒）；契约测试 3/3；`verify-deployment` **112/112**（distHash `491e260b…`）。中途 tsc 抓到 inheritedUser 越作用域（定义在反伪造辅助函数内），校验块内就地构造集合修复——tsup 无类型检查能带病构建，tsc 是唯一类型闸。未验：tail-first 排序效果、path 探针滤除量、superseded 首次真实使用，均需重启后真机观察。

### 0.0.8 自审（同轮追加）

九处改动逐条复查后修三处：① `outcomesByIdex` 拼写笔误 → `outcomesByIndex`（改名后漏改两处引用，tsc 当场抓到）；② tail-first 比较器 `Math.max(...sourceSeqs)` 遇空数组得 `-Infinity`，两两相减成 `NaN` → 比较器失效、排序退化为未定义序——改为 `tailOf` 防御（空数组返回 -1），**防御不再依赖"空 span 必被预检拒绝"这条不变量**；③ `pathLiveness` 过滤行为只被临时探针验过、零固化单测 → `tests/hex64-liveness.test.cjs` 补三用例（缺省不过滤 / 活保留死滤除且 version·constant 不受影响 / 双探针独立共存），该套件 7/7。

同时确认并记录两处设计边界：**(a)** `supersededRequirements` 只能淘汰带 `sourceRefs` 的继承条目（按上级 user seq 指认）；`origin=project` / `agent-inference` 的继承条目没有 sourceRefs，仍会跨代累积——这是 Nova 所指滚雪球的剩余半边，属已知边界（0.0.9 候选：按文本指纹指认或给宿主合并加容量上限）。**(b)** 被淘汰需求的 seq 仍留在 `inheritedUserSeqs` 允许集合内（引用历史消息永远合法），模型可显式重写一条引用旧 seq 的新条目——这是自由而非漏洞。

复验：tsc 零错 · tsup 构建 · 全套 11/11 · `verify-deployment` **112/112**（distHash `3a6e7eca…`）。

## 本轮 · 0.0.7 审计修复五项（外部审计 Nova 四条定性）· 2026-10-21

外部审计（Nova，经主人转发）四条结构性批评的源码核实结论：**①「compact_batch 部分成功粉碎 KV Cache」系误读**——`tools.ts` 自 C3/C4（10-08）起就是「每项在首个写盘前完整跑 preview 级预检（准入 verdict + 摘要契约 + NO_GAIN）」，all-bad 零写整批拒、部分坏则好项同调用落盘坏项点名；「部分成功不回滚」专指预检全过后 exchange 阶段中断的断点续传（R3-2 三轮实测推翻过全 or-nothing——原子性反而让调用方每轮重写七份好摘要）。README 已补批次语义澄清。**②「stale-output 也要填 11 字段」不成立**——autoDraft 机械轨道（0.0.6）已实现零模型介入并真机验证（-6,576 tokens 实测）；采纳其短续句半条：新增 `ACK_ONLY_RE` 白名单（`summary.ts`，整条消息 trim 后精确全等、≤4 字），纯推进短句（继续/好/嗯/ok…）丢弃时程序代填理由『纯推进指令』并标 `completedByHost`，丢弃决定权仍在模型。**③边际收益刹车采纳**——`panel-service.ts` 新增 `MARGINAL_BAND=1.3 / MARGINAL_MIN_RATIO=0.35`：未达标但在及格线×1.3 安全带内、且最佳候选预估收益比 <35% 时，`recommendation.eligibleAtNextSafeStep=false` 并给 `marginal-gain-low` 带数文案（advisory 不锁 compact），防为凑 200K 硬砍高密度前缀。**④卫生债清偿**——`tests/reliability.test.cjs` 与 `scripts/test.cjs` 内核路径改按存在性探测（env → `D:/DSH-NEXT/DSH NEXT/resources/app.asar` → 旧 `D:/DSH`，旧装已删），asar 布局 + 纯 node 运行时诚实 skip（需 `DSH_TEST_NODE=Electron` 真跑），死红灯消除（1 pass + 1 skipped，exit 0）；空摘要双守卫合并（删 `summary.ts` 英文旧版，中文版含 autoDraft 豁免说明保留）。

manifest：新增 `scripts/refresh-manifest.cjs`（重算指纹 + distHash + 安装路径 + ASAR 内核版本），偿还上轮 0.0.6 改动未刷新 manifest 的欠账；`docs/reliability-build.json` 全量刷新（sourceFiles 59 / forgeFiles 45 / optimizerFiles 2，distHash `c760f67e…`，kernel **0.2.1-rc.2**，desktopRoot/Exe 更新为 `D:/DSH-NEXT/DSH NEXT/`）。**发现**：在册 `dist/index.d.ts` 是多入口 tsup 改造前的陈旧遗留（tsup clean 后暴露 tsc 推断把声明错位输出到 `dist/src/`）；声明产物不进运行链，移出指纹册，`dist/src/` 已删，IDE 声明后续按需修 tsconfig 再纳册。

验证面：`tsc --noEmit` 零错；tsup 构建 66ms；`tests/dropped-reasons.test.cjs` **10/10**（新增 ACK 三用例：命中免填表标 completedByHost / 模型显式理由优先 / 长消息不命中照拒）；其余 7 套（gain-shortfall / mechanical-draft / protection-classify / hex64-liveness / users-substantive / replay / tool-pairing-local）全 PASS；`scripts/test.cjs` 1 pass + 1 skipped exit 0；`verify-deployment.cjs` **112/112**。未验：边际刹车与 ACK 白名单需重启后真机观察（marginal 场景需 tokens 处于及格线~×1.3 带内且最佳候选 ratio<35%；ACK 需一次含短续句丢弃的真实压缩）。

## 本轮 · 维护模式韧性、sync 单点降级、分支长消息首尾摘录与指纹收口（#16 & #13）· 2026-10-13

改动面：
- `dsh-forge-context/src/auto-tidy.ts`：`allowsTool()` 在维护期间（含 `paused` 与 `>=300k`）放行纯只读检索工具（`dailynote_read`、`lightmemo`、`code_searcher`、`everything_search`、`universal_read` 仅 `read` 模式、`ctx_meter`、`skill`、`emoji` 只读子命令），同时继续拦截 `universal_read:download`、`pwsh`/`shell`、`EditCode`、`todo_write` 等写操作，防止 `>=300k` 时 Agent 无法读取日记与代码做诊断或交接。
- `dsh-project-forge/lib/context-runtime.js`：① 新增 `userRequestsTidy()` 识别聊天框内的显式整理指令（如“主动压缩一下”）直接触发 `tidy.start(true)`，不再被 `user && wasActive` 反手暂停；② 新增 `userTurns` 跟踪真实用户插话轮次，允许该轮次内调用只读工具后继续执行后续步骤（至多 6 步）完成文本回复，彻底根治用户在 `>=300k` 插话调工具后第 2 步被 `wasPaused && !user` 直接 `reject` 变成植物人的死锁。
- `dsh-project-forge/lib/host-tools.cjs` & `lib/task-bridge.js`：`candidates` / `compact` / `compact_batch` 及内嵌面板 `context.status` / `context.candidates` 前的 `taskBridge.sync` 失败时优雅降级（回执附 `taskSync: {state: 'unavailable', reason}`），不再因 Forge 桥异常炸断整个上下文压缩通道。
- `dsh-forge-context/src/history/users.ts`：新增 `sliceUserExcerpt()`，当长用户消息（如开分支拼接历史或粘贴长日志）在预算 `>= USER_MESSAGE_FLOOR_CHARS(160)` 下截断时保留前 65% 与后 35%（中间标 `…[中间省略]…`），确保消息尾部的真实用户指令不丢失。
- 探针与构建清单同步：对齐 `scripts/probe-cc04-tools.cjs`（补齐 `forgeTasks` 持久身份与 `gainKey` 重放）与 `scripts/probe-cc06-flow.cjs`（工作预算比例与跨预设 `bypass`），全量刷新 `docs/reliability-build.json` 并解锁 #13。

验证面：`tsc --noEmit` 零错；`dsh-forge-context` `npm test` **70/70** 通过；`dsh-project-forge` `npm test` **205/205** 通过；探针 `cc04-tools`（88/88）、`cc06-flow`（12/12）、`user-messages`（U1–U3）全部 exit 0；`node scripts/verify-deployment.cjs` **110/110** 通过，`dist/index.js` SHA-256 `451b9009f006a29d243dffa671b43fcc67068b3e7307a66e1329d6ddf7a1b0a7`。

## 本轮 · 用户消息直取（枚举，而非更好的搜索）· 2026-10-11

改动面：新增 `dsh-forge-context/src/history/users.ts`——真实用户消息一等索引（判据 `source.kind === 'user'`，与保护边界/写前校验同源），`readUserMessages`（分页、newest/oldest、withText 索引模式）与 `readSpanUserMessages`（区间视图：seqs/substantiveSeqs/truncatedSeqs），两档预算分配保证"只截断、不丢条目"；`src/tools.ts`（`MIN_SUBSTANTIVE_USER_CHARS` 归位并由 tools 同名再导出，`readSpanUserInput` 委托同一实现；`SpanCandidate` 增 `userMessages`/`substantiveUserSeqs`/`truncatedUserSeqs`，按整册 24,000 字符共享预算内嵌；preview 回执增 `spanUserMessages`；`userOriginPolicy` 补"不必再翻 blocks/search"）、`src/panel-service.ts`（handle 增 `userMessages`）、`src/auto-tidy.ts`（维护闸门放行 `user_messages`）、`src/index.ts`（公开面）、`dsh-project-forge/lib/host-tools.cjs`（`forge_context` 增 `action=user_messages` + order/withText 参数 + 描述）、`README.md`。

指纹已回写 [reliability-build.json](reliability-build.json)：本轮刷新 8 项（`src/tools.ts`、`src/index.ts`、`src/panel-service.ts`、`src/auto-tidy.ts`、`tests/reliability.test.cjs`、`dist/index.d.ts`、`README.md`、forge `lib/host-tools.cjs`）与 `distHash`，并把 3 个新文件纳册（`src/history/users.ts`、`tests/user-messages.cjs`、`scripts/probe-user-messages.cjs`）。sourceFiles 60/60 指纹一致。

验证面：`tsc --noEmit` 零错；`npm test` 69/69（64 存量 + 5 新增，新套件 `tests/user-messages.cjs`：判据单一/预算不丢条目/候选与写前门同集合/从内嵌原文写摘要并提交后原文仍可枚举可读/宿主工具真跑 `action=user_messages` 并断言动作与参数在编译后的 schema 内、描述教得到）。第 5 例当场抓到一个真缺陷：动作分支、参数、描述都写了，`action` 的 enum 却漏了 `user_messages`——参数面会直接拒掉，功能对模型不可达；已修。探针 `node scripts/run-probe.mjs user-messages` exit 0（U1–U3，报告 `scripts/out/probe-user-messages.json`，官方 Electron 内核 + 已构建 dist + probe-copy 影子依赖）。

未加载：dist 已重建，运行中的宿主仍执行上一版；`forge_context {action:"user_messages"}` 与 `candidates[].userMessages` 需重启 App 后生效（重启会中断在执行的全部会话）。

范围外红项：`scripts/verify-deployment.cjs` 仍被 6 个既有 dsh-project-forge 漂移拦在 `lib/index.js`（与 #13 记录的同一批：`lib/index.js`、`package.json`、`lib/goal-control.cjs`、`lib/goal-host-tools.cjs`、`lib/goal-store.cjs`、`test/goal-control-engine.test.cjs`），本轮未越权刷新。

## 本轮 · #12 三轮实测修复（R3-1~3 + 打磨件）· 2026-10-08 23:5x

改动面：`dsh-forge-context/src/summary.ts`（ReviewContext 增 inheritedUserSeqs/describeSeq；反伪造校验豁免上级账本已验证 ref、拒绝附被指认节点摘要并说破空集结论；estimateGain 增 valueVerdict/costNote 三档分级）、`src/tools.ts`（processSummary 接线继承豁免与 describeSeq；compact_batch 改部分提交——好项同调用落盘、坏项点名、全坏保持零写拒；listCandidates 增 spanPolicy 与 projection）、`dsh-project-forge/lib/host-tools.cjs`（compact 回执顶部 primaryReduction 主指标）；测试：validation-layer 新增 4 用例 + cost-controls 存量原子断言翻转为部分提交语义。

- R3-1（最疼）：上级摘要继承的 origin=user 约束 ref 指向上级 span 的 user seq，反伪造门原要求落在本候选内 → 含 checkpoint 的小片段永久压不掉、agent 无解。修法：上级账本落盘时已验证过这些 ref 是真实 user 节点，inheritedUserSeqs 并入允许集合；agent 新写条目仍须指本候选 user seq（伪造路径未放开）。
- R3-2：预检仍一次报全结论，但好项当场提交（`partial:true` + outcomes/rejected 分列，remainingOperationIds=未产生回执的全部项）；全坏批次保持零写拒绝。#10 的原子设计按实测代价翻案：一次坏项曾让 7 份好摘要全部重抄。
- R3-3：origin=user 拒绝附 `accused:[{seq,kind,producer,excerpt(200字)}]` 并在消息内引用；userSeqs 空集时说破"本候选没有真实用户消息，origin=user 应删除或改真实来源；继承约束宿主保留无需补写"。
- R3-4：candidates 回执新增 `spanPolicy`——明写 span 只在新真实用户消息（userAdmissionSeq 变化）时失效，read/search/preview/TaskAction 均不失效，无时间上限。
- R3-5：compact 回执顶部 `primaryReduction`（宿主实测净变化，不可比时明说），三口径仍在 details。
- R3-6：gain 增 `valueVerdict`（good≥0.6/marginal≥0.35/poor）+ `costNote`（硬门 0.15/256 不动——约束保留可能正当花费）；candidates 增 `projection`（全提交后的净回收与可见 token 投影）。
- R3-6c（批量/单项干跑）#11 已上线并实测，无需改。
- 验证：`tsc --noEmit` 零错；`npm test` **64/64**（新增 R3-1/R3-3/R3-4+6b/R3-6a 四用例 + R3-2 语义翻转两处，回退即红）；`verify-deployment` **110/110 通过**；`dist/index.js` SHA-256 `720eceffb0c2e2fe528abbf42ad9c176e1d2e281cfb7d54c7a559a7c20ecdc1b`。
- **激活状态：未加载。** 运行中宿主为 #11 构建；本轮需重启 App 生效，主人择时。

## 本轮 · #11 preview/计数/字段三缺陷（N1–N3）修复 · 2026-10-08 23:00

改动面：`dsh-forge-context/src/tools.ts`（候选复验与边界报错点名 mismatch 字段/双身份说明；resolveCompactParams 空 seqs 视为缺省）、`src/auto-tidy.ts`（步数/闲置门按 steps-refusals 有效步计，budget 视图增 stepsTotal/stepsCharged）、`tests/validation-layer.cjs`（新增 N1/N2/N3 三条断言）；`dsh-project-forge/lib/host-tools.cjs`（preview 分支走 resolveCompactParams 回填 + items 批量干跑 + 工具描述补 ID 契约）。

- N1 根因：preview 分支未像 compact 那样经 resolveCompactParams 回填，按描述"可省略"只交 candidateId 时 `sourceSeqs:[]` 直撞候选复验门 → "not currently listed"；换 status 报的 `snap:` 又撞边界门 → "no longer current"。两门本身一致（都用 `span:`），死锁在宿主回填缺位。
- 修法：preview 同走回填（candidateId 单独即可干跑）；两道门的拒绝都点名 mismatch 字段与 submitted/issued 双值，并写明 span:/snap: 双身份用途；resolveCompactParams 把空数组视为缺省。
- N2：steps/idleSteps 照实计数不退（退即伪造工作），上限门改按 `stepsCharged = steps - refusals`；48 次全拒绝的运行不再吃掉步数配额，时钟上限不受影响。
- N3：quality 去 `spanUserSeqs`，统一 `substantiveUserSeqs`（与 candidates 同名）。
- C3 收尾：preview 支持 `items:[{candidateId,summary}]` 一次干跑至多 8 项，全部结论一次返回，ok 项按原序交 compact_batch。
- 验证：`tsc --noEmit` 零错；`npm test` **60/60**（#10 的 57 + 本轮 3 条，回退即红）；`verify-deployment` **62/62 通过**；`dist/index.js` SHA-256 `10dbfc31ab0ae1e0c539655021550a0f404413ee23ebaade2b0a8d60f198d00c`（reliability-build.json 已回写，含 #10 之后未回写的多轮漂移文件）。
- **激活状态：未加载。** 运行中宿主执行 #10 构建（实测回执已带 span: 身份与 userOriginPolicy）；本轮 #11 修复需重启 App 生效，主人择时。

当前指纹见 [reliability-build.json](reliability-build.json)，操作见 [README](../README.md)，本轮逐项核对见 [现场记录](field-review-20261008.md)。

- 内核 0.2.0-rc.2；枚举覆盖 Standard、PTC、Minimal、Cordis、nova-forge 五个本机预设，保留原有其他能力。
- 仅修改插件、配置与上下文面板接入；没有修改 DSH 内核、app.asar、正式聊天日志、工程数据库或 GF06 工作流代码。
- 日常任务无需工程绑定或心流。工作预算 min(500K,真实可用输入容量)，提醒/主动/优先/停止为 50%/70%/80%/100%，目标 20–30%（25万提示、35万安排、40万必须整理、目标10万–15万）。
- 本轮增加引用诊断、seq/游标读取、范围搜索、只读 preview、文件哈希核验、结构保留报告、计量来源与自动建议。保留原有幂等、取消、保护、落盘及预算闸门。
- 压缩 40/40（39 个子用例及父测试），Forge 154/154，TypeScript/构建/声明/官方桌面模块加载通过。上一轮 goal-scheduler 的失败已随独立 GF05 施工更新；本轮没有替它修改实现或断言。
- 测试无付费模型请求、无生产会话写入。真实日志只读验证了两个已遮蔽正文块可完整读回。语义完整性仍非机器证明；文件哈希 current 仅证明核验当时字节一致。
- 本轮面板收尾缓冲、阈值、目标、失败明细在合成浏览器页面验收；生产宿主重启后的启动日志已确认 Forge 加载；未触发实际模型压缩。
- profile junction 指向当前构建，**新宿主于 19:25 重启，启动日志确认 Forge 已加载**。没有主动中断正在运行的 DSH 或重放附件中的真实压缩请求。
- 维护状态位于宿主内存，重启重新计量；压缩账本与用户固定内容持久化。仅更新本轮上下文代码无需更换工程 daemon。实际桌面为 D:/DSH/DeepSeek Harness.exe；测试使用其 resources/app.asar/dsh 内的官方模块（只读）。

备份：context-work-budget-20261008-133830、context-cordis-20261008-144158、context-summary-refs-20261008-182804，均位于 C:/Users/szou5/.dsh/backups/。

新建/升级预设后重新执行覆盖测试。第三方 optimizer 更新可能覆盖其旁路接入，部署指纹检查会检测变化。

本轮新增只读 evidence 指纹入口、有限收尾缓冲、失败明细、ongoing-stage 分类与宿主请求净减少主指标。构建指纹 `edfd130e455276794c42217b6c5ed76c6191893c69f9a6877c60be18f2012ea7`。备份见 `C:/Users/szou5/.dsh/backups/context-scheduling-20261008-190607`。

## 本轮 · #10 写前校验层（C1–C8）修复 · 2026-10-08 22:20

指纹已回写 [reliability-build.json](reliability-build.json)：本轮刷新 19 项，其中 9 项属本轮改动，其余为 11:34 之后多轮改动从未回写；**只刷新哈希，未放宽任何断言**。

- 改动面：`src/summary.ts`、`src/tools.ts`、`src/auto-tidy.ts`、`src/history/read.ts`、`src/index.ts`、`dsh-project-forge/lib/host-tools.cjs`（C6 退还接线）；新增 `tests/validation-layer.cjs`；同步 `tests/reliability.test.cjs` 与 `tests/auto-tidy.cjs` 中随行为变更而过期的期望。
- 验证：`tsc --noEmit` 零错；`npm test` **55/55**（存量 48 + 本轮新增 7 条，逐条对应 C1–C8，回退修复即变红）；`verify-deployment` **62/62 通过**；`dist/index.js` SHA-256 `06777061210fcdb663ea51cdf28d5de793f0218340c5720adbc9a782d2d0378d`。
- **激活状态：未加载。** 运行中的宿主仍是本轮之前的构建（工具回执里候选身份仍是 `snap:` 而非 `span:`）。要让本轮修复生效必须重启 App（会中断所有执行中会话），需主人择时。
- 探针回归 **13/16 通过**。三条红项根因均已定位，且**不在本轮改动面内**，需各自独立工作项：
  - `cc04-tools`：`expected closed-stage, got stale-output`（阶段归属路径）。
  - `cc06-flow`：`tiny window not refused` —— 探针与本仓 `docs/cc06-flow-governance.md` 都期望 `readPressure` 对小窗口返回 `unavailable "leaves nothing"`，但该分支在 `src/` 中并不存在。
  - `cc08-ship`：`ENGINE_UNAVAILABLE`（合成装配下取不到 forge 预设的压缩服务）；本轮对 `host-tools.cjs` 的改动只在失败路径，未触及该门。
  - 另：`log-shape` 需真实会话日志作参数（已用被测量会话 `session-6c2d96df` 跑通）；`cc07-panel` 修了两处陈旧调用元数，并把「包不存在→降级」在部署 junction 下不可构造一事**显式记为未测**（`FORGE_CONTEXT_UNAVAILABLE` 目前无其它覆盖点）。
