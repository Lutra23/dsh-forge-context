# 压缩插件审计：2026-10-08

结论：事务与原文恢复有可用基础，但目前仍是未完成验收的原型。需要先修复候选稳定性、读取预算、工程状态适配和回执真实性，再接压力提醒、整理请求与长工程自动运行。无需推倒重写。

本次检查覆盖 `dsh-forge-context` 和 `dsh-project-forge` 的接入代码。检查期间插件目录被外部移除，随后经 Forge 恢复。下述动态结果已在恢复后的构建产物上重新复现；不是仅沿用恢复前的判断。

## 验证范围

- 当前桌面运行时：`D:/DSH/DSH Desktop/DSH Desktop.exe`，内核 `0.2.0-rc.2`。
- 恢复后受测 dist SHA-256：`ea4212dccf3c3df84874f341dd92f7fa69921f00a69e6acc68f3c3d5f1eec743`。
- [10 个审计场景的原始结果](audits/20261008/report.json)、[复现脚本](audits/20261008/audit.cjs)、[源码指纹](audits/20261008/fingerprints.json)。结果中记录异常或错误行为，脚本退出 0 只表示完成采集，不表示插件通过验收。
- 使用官方 Session、模块加载器和压缩引擎，但会话全是合成数据。`session/flush` 使用内存测试监听器；落盘失败场景使用返回 false 的 mock。未读写生产聊天，未调用模型，没有 API 消耗。本次未验证真实磁盘持久化、用户实际会话恢复或模型摘要的准确率。
- `tsc --noEmit` 通过；完整 Forge 入口加载与 7 个工具注册通过（`dsh-project-forge/test/desktop-plugin-load.cjs`）。
- package.json 的标准 test 命令实际执行 **0 个测试**，因为 `tests/*.test.mjs` 没有匹配文件。现有 `scripts/probe-cc*.cjs` 不是这个命令的一部分。
- 恢复后部署检查一度为 24/25：插件本地存在 `node_modules/@deepseek-ai`，不满足检查器的“无本地内核副本”条件。目录内是实际包，不能直接断言都是 probe shim；需核对真实解析路径。构建清单的旧 dist 指纹也没有随恢复脚本中的新指纹同步。

## 需要优先修复的问题

### 1. P1：正常消息追加就可能让刚返回的候选失效

位置：`src/tools.ts:189`（生成候选）、`:440`（提交时重新列出候选）。

候选是“当前最大未保护连续区间”，最近 8 个消息节点受保护。调用 candidates 后追加普通 assistant 消息，尾部保护窗口移动，旧区间扩展，candidateId 改变。虽然 snapshotId 未变、原来的 sourceSeqs 全都还有效，提交仍因必须完全等于新列表中的一项而被拒。

复现：候选 `[4..13]` → 追加一条普通消息 → 新候选 `[4..14]`；提交原候选返回 `STALE_SNAPSHOT`。真实 candidates → compact 之间自然会产生消息，不能要求 Agent 靠不断刷新规避。

修复：验证原先签发的不可变 sourceSeqs、内容指纹和当前保护条件；允许区间之外追加，不要求原区间继续等于当前最大的候选。另需保证 `candidates(limit>8)` 返回的后续候选不会被 compact 内部默认 limit=8 拒绝。验收必须包含真实工具调用/结果对，而不是 candidates 后立刻从测试代码直接 compact。

### 2. P1：首次原文读取绕过分页与 token 上限

位置：`../dsh-project-forge/lib/host-tools.cjs:107`。

没有 cursor 时调用 `readBlockFull()`，内部把所有分页重新拼接。模型侧首次读取因此拿不到分页游标，`maxTokens` 也不起作用。

复现：`forge_context read` 传 `maxTokens:100`，返回 **115000 字符**，内部读了 29 页。这会把刚压缩掉的上下文一次性灌回来。

修复：模型工具首读和续读统一用 readPage；显式完整阅读可保留给人类面板。首读也必须把 maxTokens 传入；响应元数据与正文一起受总预算约束。

### 3. P1：Todo 状态与任务标识适配错误

位置：`src/state/snapshot.ts:170`、`src/state/stage.ts:67` 和 `:98`；对照 Forge `lib/task-bridge.js` 的 mirror 实现。

- Forge 镜像的已完成状态是 `completed`，这里仅把 `done` 判为 finished，已完成项被归入 upcoming。
- blocked/paused 等在原生 Todo 中投影成 pending，并把真实状态放进显示文本；这里只读 status，因而丢失受阻状态。
- 标题 `#2` 是工程内序号，不是数据库 taskId；这里用它与持久 taskId 比较。例如焦点 taskId=102、面板序号=2 时无法正确匹配。

复现：completed 被识别为 upcoming，blocked 行也被识别为 upcoming，活动任务 focused=false。虽然 bound=true，阶段与身份信息仍然错误。

修复：接入已有 `task.sync` 的权威记录，明确保存 seq、taskId、status、revision 和 owner；保留原生 Todo 作为显示投影。不要继续按标题序号推断持久身份。现有测试使用 done/doing 且让序号等于 ID，掩盖了这个问题。

### 4. P1：重复压缩没有可靠继承之前保留的约束

位置：`src/summary.ts:189`、`src/tools.ts:475`。

审查主要检查 requirements 非空，没有校验已保留约束是否继承，也没有校验声明的 sourceRefs 是否能支撑内容。taskRefs 只在整个数组为空时补齐，部分漏项也可能通过。

复现：第一次摘要保留 `MUST_PRESERVE_THIS_CONSTRAINT`；第二次对包含该摘要的区间提交一份仅有“继续工作”约束的新摘要，两次都 committed，原约束退出模型当前上下文。原文仍在日志中，所以这不是物理删除，但 Agent 不主动检索就会忘记。

修复：把必须保留的约束、未决事项、任务引用作为可追踪的结构化记录，二次压缩从父摘要继承并按 ID 校验；普通文字允许重写。结构检查不能宣称证明了语义完整性，需要额外的人工或离线质量评估。

### 5. P1：底层重放会把未确认落盘误报为成功

位置：`src/compaction/transaction.ts:153`。

第一次 flush 返回 false 时回执正确标为 needs-reconciliation/unconfirmed，但日志内已有 clean compaction/end。重放同 operationId 时直接依据内存日志返回 committed/confirmed，没有再次调用 flush。

复现：第一次未确认，第二次 confirmed，总 flush 调用次数仍为 1。

修复：日志中有成功结束事件，不等于已证明持久化。重放应重新经过持久化确认，或沿用可证明的持久回执；不能从内存日志推导 confirmed。

### 6. P1：施工图精简入口必然抛异常

位置：`../dsh-project-forge/lib/host-tools.cjs:158`。

`import()` 返回不可扩展的 ESM module namespace，代码却给它赋值 `mod.__blueprintVaults`。

复现：合法 revise 请求抛 `TypeError: Cannot assign to property '__blueprintVaults' of [object Module]`，没有发出写入。

修复：状态放在插件服务实例或普通 Map 中。此外，要把下面的版本恢复和换行问题一并处理，不能只修到“能写文件”。

## 其他功能缺陷与交付缺口

### 7. P2：公开 compact 入口无法幂等重试

位置：`src/tools.ts:426`，以及后续调用 commitCompaction 的顺序。

重复提交一份已成功的请求时，先被 snapshotId 变化拒绝，根本到不了底层 operationId 账本。模拟“操作完成但回包丢了”时，第二次返回 STALE_SNAPSHOT。

应在当前候选校验前处理同 operationId 的结果查询与冲突检查，同时执行第 5 项的持久性复核。结果不明时应能查询既有操作，避免 Agent 改一个 ID 再试。

### 8. P2：一次摘要太长会永久封住本次会话中的同一来源区间

位置：`src/tools.ts:458` 和 `:489`。

NO_GAIN 缓存仅用 sourceHash，而收益由“来源 + 摘要”共同决定。

复现：先提交 50000 字符摘要得到 NO_GAIN，再换成很短的合法摘要仍被缓存拒绝；同一短摘要在没有该缓存时能 committed。

应区分“来源区间本身太小”和“这一份摘要太长”；按请求内容缓存结果，允许有界地提交更短摘要。防循环应计重试次数，不能堵死有效修正。

### 9. P2：施工图版本库不是持久可恢复的版本历史

位置：`src/blueprints.ts:486`；Forge `lib/runtime-api.cjs:60`。

版本只存内存 Map，重启就丢。最终 documents.rewrite 直接 `fs.writeFileSync` 覆盖文件，没有走常规 Forge 代码变更节点的持久快照路径。OP 操作回执不等于保存了文件原文。

应先持久保存旧版本和引用映射，再原子替换文件；重启后应能列出版本并恢复。修复 revise 后必须验收这一点。

另一个已复现的问题：parseBlueprint 对 CRLF 归一化后哈希，BlueprintVault.plan 却哈希原始文本。Windows CRLF 文档刚 outline 后马上 revise，也会得到 STALE_SNAPSHOT。所有路径必须统一内容规范化。

### 10. 尚未接入的能力不应计为完成

- getSharedPanelService 的实际调用未提供 pressureSource；status 仍返回“压力计量未接线”。没有实际压力输入，55%/70% 提醒和 85% 心流容量暂停不会按这套策略运行。
- request-summary 可以入队，但没有实际调用 deliverSummary 的消费者。点击面板请求不等于 Agent 收到整理指令。
- token-optimizer 旁路目前是策略函数，尚未落实为真实按会话旁路。其 preset 判定使用 `forge`，实际配置为 `nova-forge`，接入时也须统一。
- 这些缺口在 BUILD-MANIFEST 中已有明示；问题在于“插件写好了”的整体验收尚未覆盖它们。

## 值得保留的部分

- 复用官方 compaction 事务和已知事件类型，没有新增会导致旧宿主拒读的日志事件。
- 压缩前检查 sourceSeqs 的连续性、系统首节点与工具调用配对；预取消可在写入前拒绝。
- 原始消息仍在日志，摘要是替换当前可见上下文；合成场景中可确认被移出的原文仍能在日志找到。
- 有显式 summary provenance、边界快照、哈希检查和未确认回执概念；主要问题是这些机制在上层未正确接合。

## 建议施工顺序

1. 保持完整插件入口加载通过，固定本次源码和构建指纹。
2. 修候选稳定性、首读分页、Todo 权威适配；补正常工具轮次的集成测试。
3. 修约束继承、幂等重试、落盘确认与 NO_GAIN 重试策略。
4. 修施工图 revise、CRLF 哈希和持久版本恢复。
5. 接压力计量、安全点整理请求与按预设旁路，最后做合成会话“压缩 → 进程重启 → 原文检索 → 回退”验收。
6. 让标准测试命令真正发现这些测试，不能把 0 tests 或仅文件布局检查当作功能验收。

本次仅重新补回被恢复操作覆盖的 ESM 入口加载修复；以上待修项没有擅自重构。未修改 DSH 内核、用户聊天记录或生产施工图。
