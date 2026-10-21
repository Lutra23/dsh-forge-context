# 现场反馈修复记录 · 2026-10-08

本轮只改压缩插件及 Forge 的上下文工具/面板接入。没有改 DSH 内核、GF06、正式会话或工程数据库，没有调用付费模型。

| 现场问题 | 核对与落地 |
| --- | --- |
| 引用拒绝不指明位置 | 该次 requirements[1].sourceRefs 中的 1460 实际是 step/start。纯文本错误现在保留错误码、字段、最多 8 个错误 seq 和修正提示；不猜替代编号、不静默删除约束。候选返回引用规则，明确精确列表不是首尾区间。 |
| 原文读不到、预览错位 | 新增 read {seq}、read {blockId,offset}、仅传 cursor、分页 blocks；search 支持 all/surface/candidate 与 offset。命中最近优先；Unicode 匹配使用原文偏移。修复 readAll 已读完目标块却报告未完成的标记。 |
| 只有压缩比 | 含真实用户消息的候选必须有 origin=user 的保留条目。既有上级约束、未决项自动合并，已知任务验收文本由宿主补入。preview/compact 的 quality 显示保留计数、缺失的验收信息与哈希核验数；语义完整性明确为 not-verified。建议摘要额度封顶 8192 tokens，不能为凑额度删除约束。 |
| 哈希一律 declared | 宿主在会话工作目录内核验 SHA-256，含路径/链接范围检查、文件大小与变化检查。匹配 current、不符 expired、读不到 unreadable；无有效哈希、超范围、超预算 declared，附原因。记录 checkedAt/mtimeMs/size/actualHash，提交重新核验。仅证明字节一致，不证明工程完成。 |
| 候选移动 | 已存在最近 128 个候选缓存；新增回归证实重新列出更长候选后，旧候选仍可提交。新增 candidatePolicy 说明缓存与失效条件。用户/任务边界、内容、保护及表面替换仍重新检查。 |
| 没有 dry-run | 新增 preview，共用提交校验，展示精确遮蔽 seq、前后节点数、保留规则、保护内容和有长度上限的摘要预览。零日志写入、零模型调用；预览不绕过正式提交检查。 |
| token 数不一致 | 官方内核 prepareCompaction 中 shadowedTokenCount 是所选可见节点 heuristicTokens 求和；gain 是插件正文估算。输出注明口径，另返回 hostMeasurement 的请求前后复测。旧回执保持原始记录，不回填新字段。 |
| 自动整理不透明 | status 和面板显示阈值原因、建议候选及目标摘要额度；建议不保证最终选择。227,755 低于 250,000 自动阈值；automatic.commits 只统计本轮维护，直接 compact 不计入。 |

真实会话只读核验：seq 1450（6676 字符）与 1461（13079 字符）均已由摘要 1933 遮蔽，分页读回与原文逐字一致；seq 1460 无正文，类型为 step/start。没有重放用户的压缩请求。

验证：压缩 34 个子用例及父测试共 35/35；完整 Forge 回归 122/122；TypeScript、构建、声明及官方插件加载器通过。测试涵盖错误零写入、跨代引用保留、已遮蔽原文恢复、Unicode 游标、预览后 pin 变化、哈希变化和链接越界。自动整理仍以合成会话回归为证，没有借本轮主动触发生产模型。

本轮产物通过 profile junction 部署，运行中的宿主仍需在任务结束后重启加载。详情与指纹见 BUILD-MANIFEST.md / reliability-build.json。

修复前备份：C:/Users/szou5/.dsh/backups/context-summary-refs-20261008-182804。临时测试目录 C:/Users/szou5/AppData/Local/Temp/dsh-context-evidence-C2Oy63 的清理被自动审批拒绝（blocked by policy），保留未再尝试；后续新用例的临时目录已正常清理。

## 第二轮现场反馈：调度与口径

已完成25万提示 / 30万安排 / 35万必须整理，目标10万–15万；有宿主进行中Todo时最多3步/2分钟收尾。补充 forge_context evidence 只读指纹核验，维护期间可用；保存失败时间/步骤/工具/动作/原因；主指标改为宿主请求前后差值，估算与遮蔽体积保留独立定义；进行中阶段标记 ongoing-stage。

实际 DeepSeek Harness 内核 0.2.0-rc.2 的40项压缩测试、134项Forge测试通过。合成浏览器验收见 scheduling-ui.png；未调用生产模型，运行中的宿主需重启加载。
