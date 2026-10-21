# 0.0.3 升级说明（面向 0.0.2 用户）

产物：`dsh-external-dsh-forge-context-0.0.3.tgz`（250,338 B / 35 文件，SHA-256 `B5407EEE1476BC5A085141FF4D9EA862DEDD8527CCE8B0C9D40466BF22FCB235`）。

## 五项行为变更

### 1. 压缩后回填「热上下文」（WP1）
压缩确认消息后面会拼一段 `## 压后热上下文`：最近改动文件（最多 5 条）、进行中任务、pins（全部从会话自身事实收集，非拍脑袋）。块有 2048 字符硬上限，超限时按 pins → 任务 → 最旧文件行依次丢弃。无事实时整块省略。

### 2. 候选带可裁剪体积（WP2）
`candidates` 每个候选新增 `prunableTokens` / `prunableAvailable`：span 里工具结果块占多少。NO_GAIN 报错在 `prunableTokens > 0` 时会分岔提示——"先裁工具结果（zero-write、不算失败）再压剩下的"。

### 3. tail window 按 round 有界（WP3）
保护窗口不再逐节点向前爬到天荒地老，改为「最近 2 个 API round」为回溯上限。新增保护原因 `unpairable-surface`：整段都找不到可切点时会在 status 的 protectionCounts 里明确报出来（旧版只会报 recent-tail，让人误以为只是尾巴长）。修复场景：一个未闭合工具交换曾把整段历史圈成保护区（候选 0、手动整理也死）。

### 4. 摘要 prompt-too-long 自动重试（WP4）
手动 `/compact` 触发模型摘要时若请求超窗，自动从头部丢弃最老的 round 重试（最多 3 次）；三次耗尽报 `BUDGET_EXCEEDED` + `narrow-range`（建议缩窄范围）。**authored 摘要（工具提交）零模型调用，不受影响。**

### 5. 摘要必须覆盖实质用户消息（WP5，⚠️ 行为变更）
`compact` 的摘要现在要过覆盖率闸门：候选内每条**实质用户消息**（≥8 字符）要么被某条 `origin=user` 的 `sourceRefs` 引用，要么在 `summary.droppedUserSeqs` 里显式声明丢弃。违反会被拒：`INVALID_SUMMARY`（零写拒绝，不占失败预算），错误信息列出未覆盖的 seq。短提示句（"."、"继续"）不算实质消息，不需要声明。**如果你在 0.0.2 上跑自动压缩脚本，升级后摘要要补 `droppedUserSeqs` 或 sourceRefs。**

### 6. WP6（跨保护段单事务）改判未实施
测量结论：内核 `compactRegion(start, end)` 只收单个连续区间，多段单事务在插件层不可能不绕开官方协议（失去账本/继承约束/NO_GAIN 记忆）。多段场景继续用 `compact_batch`（一次调用、多事务）。详见 `docs/BLUEPRINT-compaction-optimizations.md` 的 WP6 改判节。

## 安装（与 0.0.2 相同）

1. tgz 解到 profile 的 `node_modules\@dsh-external\dsh-forge-context\`（或 `npm i <tgz> --no-save` 后核对 junction）。
2. peer 不变：内核 0.2.0-rc.2 世代、`@deepseek-ai/cordis ^4.0.1`。
3. **重启 App**（宿主插件，组装期 import 一次）。

## 装完自检

- `forge_context status` 正常返回（引擎 `ForgeCompactionEngine`）。
- `candidates` 返回的候选带 `prunableTokens` 字段。
- 下一次真实压缩后，上下文里出现 `## 压后热上下文` 块。

## 回滚

重装 0.0.2 tgz 并重启即可；0.0.3 没有动任何持久化格式（账本、摘要块 schema 均未变，`SUMMARY_SCHEMA_VERSION` 仍是 1）。
