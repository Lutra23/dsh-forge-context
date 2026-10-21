# DSH 上下文整理

这是覆盖本机 Standard、PTC、Minimal、Cordis 与锻造模式的上下文插件，沿用 DSH 官方会话与压缩事务。日常任务无需绑定工程、启动心流或创建 goal。全部变更在插件与预设接入层，不修改桌面内核。

> 当前发布：**0.0.9（内部 tgz）**。安装/回滚见 `SHARE-0.0.9.md`；宿主需为支持 `supersededOpenIssues` 的 `dsh-project-forge`（`0.4.1-local.5` 或更高）。

Agent 使用 `forge_context status → candidates → read → preview → compact`。`preview` 共享摘要、保护和文件哈希校验，返回将被遮蔽的精确 seq、预计表面节点数、收益估算、硬令牌计数与闸门结论（`ok`/`code`），**不返回摘要正文**——正文每回显一次就占一次上下文，而它本来就在你自己刚写的那份草稿里。不写日志、不调用模型，也不预留执行许可。`compact` 的 `operationId` 是稳定重试身份；重试同一操作须保留原参数。普通工具往返不会使已签发候选失效；新用户输入、任务内容变化、表面替换或新增固定内容会重新检查。最近 128 个候选在当前宿主缓存中保留，新 candidates 的尾部增长不要求重抄旧候选；重启或淘汰后须重新获取。`NO_GAIN` 允许改写为更短摘要，但不应反复提交完全相同的内容。

连续压缩会保留上一层摘要的约束、决策、未决项和证据引用；任务状态与已知验收条件从 Forge 补齐。候选含真实用户消息时，至少需要一条 `origin=user` 的保留约束，其他来源不能顶替。预览与回执的 `quality` 报告保留数量、验收信息缺失及核验结果；`semanticCompleteness` 会区分 `requirements-carried`、`not-verified` 与 `not-applicable`，三者都不等于“语义无损已被证明”。原始历史保留，可搜索和分页读取。

真实用户消息不再需要先考古再压缩。每个候选自带区间内的 `userMessages`：seq、原文开头、字数、是否有附件、是否已在表面被摘要遮蔽；`substantiveUserSeqs` 就是必须体现为 `origin=user` 的 seq，`truncatedUserSeqs` 点名哪些要用 `read {seq}` 取全文。整册 `candidates` 回执共用 24,000 字符的内嵌预算（候选多则每项收窄，下限 1,200），单个长消息不会挤掉其它消息——预算只截断，不丢条目。判据只有一条：`source.kind === 'user'`，与保护边界和写前校验同源，插件注入的快照（memo、技能目录、compact-checkpoint、forge-context-retired 等）不会被算成用户。

需要按人回查历史时用 `forge_context {action:"user_messages"}`：直接枚举本会话全部真实用户消息，零关键词。`order=newest`（默认，最近优先）/`oldest`，`offset`/`limit` 分页，`withText=false` 只出索引（seq/字数/是否实质/是否已被遮蔽）。列表只给指针与**截断的开头**，不是原文副本；全文始终用 `read {seq}` 取回，日志仍是唯一正文来源。压缩维护闸门期间该动作与 `read`/`search`/`blocks` 同档放行。

`evidenceRefs` 提供本会话工作目录内文件路径和 64 位 SHA-256 时，宿主核验字节：一致为 `current`、不符为 `expired`、无法读取为 `unreadable`；并记录 checkedAt、size、mtimeMs 与实际哈希。缺哈希、超出工作目录或核验预算则保留 `declared` 并说明原因。目录由宿主取得，链接目标也检查范围；单文件上限 8 MiB、单次共 32 MiB / 64 文件。预览后提交会重新核验，`current` 只证明核验时字节一致，不证明测试或验收通过。

`read.maxTokens` 限制返回正文的估计 token 数，不包含字段名等 JSON 开销；整页另有字符上限。极端附件元数据装不下时返回明确错误，避免不前进的游标循环。固定内容写在兼容的 `todo/write` 附加字段中，只有宿主确认 flush 后才返回 `confirmed`。

原文入口支持 `read {seq}`、`read {blockId, offset}` 或直接传搜索/上一页返回的 `cursor`。`blocks {offset, limit}` 列出正文块；`search {query, scope}` 支持 all（默认，最近优先）、surface、candidate（另传 candidateId），用 nextOffset 翻页。搜索命中的 start/end/previewStart/cursor 使用原始正文 UTF-16 偏移，避免 Unicode 大小写转换造成错位。`onSurface=false` 表示已遮蔽或非表面块，仍可读取；不能据此推断原文已删除。

摘要的 `requirements[].sourceRefs` 只填候选精确 seq 或保留上级摘要来源。范围 1430–1895 不意味着其中每个数字都可引用，`step/start` 没有正文；任务 ID、工具调用 ID 也不是正文 seq。错误会在纯文本中给出字段与错误编号，并提示 `revise-summary`。定位无法确认时可省略这一可选字段，但保留约束正文和真实来源类别，不猜相邻编号。

## 摘要字段（summary，13 项）

宿主 `summarySchema` 以 `additionalProperties:false` 接收；未声明的字段整条拒收，且报错不含字段名，排查成本极高。字段全集：`summary` / `requirements` / `taskRefs` / `decisions` / `evidenceRefs` / `openIssues` / `supersededOpenIssues` / `supersededRequirements` / `nextAction` / `droppedUserSeqs` / `droppedReasons` / `files` / `pinned`。

- `droppedUserSeqs` 与 `droppedReasons[{seq,reason}]` 成对出现：丢弃真实用户消息必须写理由（纯状态汇报可用预置词表），带实质约束的消息应标 `origin=user` 保留，而不是用理由抹掉。
- `files`：本段涉及路径的字符串数组；去重后 ≤200 条，含空串或超限整条拒绝。
- `pinned[{seq,reason,text}]`：把某 seq 原文钉进摘要，`seq` 必须在候选 `sourceSeqs` 内，`reason` 缺省为 `pinned`；正文始终按原文回填，模型给的 `text` 与原文不一致会标记 `completedByHost`。
- 契约约束：引擎 `draft.*` 支持的字段必须是 `summarySchema` 的声明子集。`dsh-project-forge/test/host-tools-schema.test.cjs` 对此做可红断言（另含 object 节点全闭合、files/pinned 锚点）；引擎加字段而宿主漏声明时测试直接红。

`preview {autoDraft:true}` 零写返回机械草稿：程序从原文抽取路径/版本/常量/活跃 64 位哈希并给出 `hardTokens` 计数，模型不转抄；`gate.ok=false` 且 `code=NO_GAIN` 或 `valueVerdict=poor` 表示净收益不足，应改短摘要或放弃该候选。

`summaryBudgetTokens` 是不超过 8192 tokens 的建议，不能为凑预算删除约束。`gain` 的 spanTokens/summaryTokens/reclaimed 是插件正文估算，ratio 不是质量分；`receipt.shadowedTokenCount` 是官方 TokenMeter 对所选可见节点的 heuristicTokens 求和；`hostMeasurement` 是当前请求压缩前后的宿主复测，只在同一路由且读数可用时比较。三种口径分开，不相加。

`status.recommendation` 显示下个安全步骤是否达到自动条件、原因与建议候选；这只是建议，Agent 仍须核对正文再选择。`automatic.commits` 只统计本轮自动/面板维护，直接 compact 不计入；例如 227,755 tokens 尚未达到 350,000 自动阈值，手动压缩期间 idle/0 并不表示失败。

在 DSH 左侧 **施工图 → 上下文** 可查看压力、固定内容、请求整理。忙碌会话在下一个安全步骤接收整理请求；写入会话前可取消。请求、固定内容和状态均按会话隔离。查看原文不调用模型；点击“请求整理”会启动或追加 Agent 工作，使用当前会话的模型预算。

在 **施工图 → 文档 → 版本与回退** 可比较精简前正文并恢复。Agent 用 `forge_blueprint outline/read/revise/versions/restore`；精简须保留工作包 ID 和可识别的交付验收文本。旧正文保存在 Forge 数据库的独立版本表内，回退同样保留回退前正文。外部改动导致哈希冲突时拒绝覆盖。`prepared` 表示中断后需要核对，不代表成功。

工作预算的分母是**模型窗口**：比例直接作用于窗口，说 30% 就是 1M 窗口下的 300K，中间不再经过任何自造基数。每个阈值再与宿主给出的可用容量（窗口扣掉输出预留与安全余量）取较小值，所以小窗口不会被比例算出一个装不下的数字。窗口未知时只观察，正在整理的会话则暂停并显示原因。计量来自宿主 TokenMeter，未写入历史的待处理消息使用宿主估算并明确标注来源；这不是注意力质量的实测保证。

| 阶段 | 1M 模型默认值 | 行为 |
| --- | ---: | --- |
| 提醒 | 300K（30%） | 提示准备整理 |
| 安排整理 | 350K（35%） | 无进行中任务即开始；有进行中任务可短暂收尾，最多 3 步 / 2 分钟 |
| 必须整理 | 400K（40%） | 不再延后，暂停普通任务工具及工程自主续跑 |
| 停止自主续跑 | 500K（50%） | 不再自动发起任务或整理；模型仍有空间时可在面板明确请求整理 |
| 目标 | 150–200K（15–20%） | 压到不高于 200K 即结束维护；150K 只是「还能再省多少」的参考，不驱动行动 |

小窗口同理按窗口比例，再与容量取小：128K 窗口的停止线是 64K（50% × 128K），不是容量上限 113K。预算比较使用 tokens。

自动整理复用当前会话 Agent，不在空闲聊天里偷偷启动新任务。代码状态机限制每轮最多 48 个步骤、12 个无进展步骤、3 次失败、8 次维护续步、10 分钟。整理仅允许上下文查询/压缩和必要的只读工程查询；阻止写文件、Todo 完成、Shell、委派等无关操作。真实 committed + confirmed 回执、不同操作身份和宿主复测下降才算进展；口头完成、重复回执及估计收益都不算。整理不算工程进展、不重置原心流/目标预算。

没有安全候选、保护内容太多、反复无收益、回执不明、路由/预设切换、取消或新用户插话，会停止后续整理并说明原因。达到模型实际可用输入容量时不再调用模型，保留本地面板查询。可用“请求整理 / 重试”重新开始；已暂停的工程要手动继续。维护状态保存在当前宿主进程内，重启后按新计量重新评估；固定内容与压缩账本仍持久保存在会话中。

受管理预设的 Basic 自动压缩、工具结果裁剪以及 token-optimizer 2.2.2 的竞争性改写/缓存/压缩调度仍旁路。**原生手动 `/compact` 已恢复**：空闲时由同一压缩服务委托官方实现，沿用宿主维护预留、压缩锁、取消和落盘规则，使用当前模型进行原生摘要。它采用官方范围与摘要规则；Forge 的结构化质量检查用于 `forge_context` 路径。没有注册第二个压缩后端。日常任务与各受管理预设同样可用。

降低整理往返：优先 `forge_context compact_batch {operationId, items:[{candidateId, summary}, ...]}`，每批 1–8 个不重叠候选。`snapshotId/sourceSeqs` 可由宿主从候选缓存补齐，不必手抄。**批次语义（0.0.7 澄清）**：每项在首个写盘前完整跑一遍 preview 级预检（准入 verdict + 摘要契约 + NO_GAIN 全在里面）——全部不过则整批零写拒绝并逐项点名（坏项带字段、好项列出，一轮修完只重提坏项）；部分不过则好项在同一调用内落盘、坏项等修。所谓「部分成功不回滚」专指预检全过之后 exchange 阶段遭遇宿主中断/插话/落盘不明的断点续传语义——此时前缀缓存已被合法 exchange 打断（压缩固有代价），续传避免的是重写七份好摘要，不是在制造额外粉碎。达到维护目标即停止余项。各项稳定身份为 `operationId-0`、`operationId-1` 等；成功项原参数重放不再写入，重启后仍可查询。未执行项的候选已过期时重新取候选，并使用新的批次身份。

默认回执仅包含事务状态、收益与摘要块 ID；完整账本用 `forge_context receipt {operationId}` 按需查询。成功压缩的单一、相邻工具调用/结果会被兼容的短回执替换，原文仍在日志；混合工具、包含其他文字、失败、部分完成或正在进行另一压缩事务时保持原样。当前上下文里已有的原文无需为流程全文重读，只补读不能确认的信息。面板/`status.budgetAnalysis` 展示保护正文、总候选、批次收益和整理后请求估算；正文估算不是精确请求价格，不能据此删除保护内容或声称完成。

`dsh-project-forge/context-presets.patch.yml` 为当前内核 0.2.1-rc.2 的四个普通预设提供接入；原有预设工具和配置逐项比对保持一致。覆盖测试枚举全部已安装预设，目前为上述五个，避免固定名单漏掉 Cordis 等模式。新增或自定义预设须装配 `@dsh-external/dsh-forge-context` 压缩服务，运行时按服务能力识别，不凭名称强行压缩。升级 DSH 或修改预设后应重新运行配置覆盖测试。第三方 optimizer 升级可能覆盖接入补丁，部署校验会检测变化。

若遇到“没有装配受保护的压缩服务”，先查看 `forge_context status` 的 `engine.preset` 与 `engine.configured`。预设以当前实际挂载为准，会话头可能仍保留最初的模式。配置更新后需重启宿主重新装配；恢复后重新获取 candidates 并核对摘要引用，不直接重放旧候选。测试使用真正的官方预设注册器与隔离作用域，验证 Cordis 不会误取其他预设或宿主根级的压缩器。

开发验证（不调用付费模型，不读取生产历史）：

```powershell
npm run typecheck
npm run build
node --test tests/*.test.cjs
node scripts/test.cjs
node scripts/verify-deployment.cjs
```

发布门禁必须用 Electron Node 真跑 `scripts/test.cjs`，把 asar 内核路径设为 `D:/DSH-NEXT/DSH NEXT/resources/app.asar`，并显式设置 `DSH_TEST_NODE` 指向 Electron；普通 Node 会 skip `reliability`，`1 pass / 1 skipped` 不是通过。可用 `DSH_KERNEL_ROOT`、`DSH_PROFILE_DIR` 覆盖路径。旧 `probe-cc*` 脚本只保留考古用途，不作为当前验收入口，避免修改部署依赖。

本次更新生效需要重新启动 DSH 宿主；未修改工程数据库服务。请等待现有任务结束再从 DSH 菜单退出；关闭窗口可能只是隐藏。源目录与 profile 使用 junction，共享文件，但运行中进程不会自动重载已导入的 JavaScript。

## 2026-10-08 调度与核验补充

本轮阈值单位经用户确认：30 万提示、35 万安排、40 万必须整理；目标 15 万–20 万。目标是宿主完整请求读数，不是摘要正文长度。受保护内容不能为达标而删除；没有安全候选或连续无收益时暂停并说明原因。

摘要里有两类内容，作者不同：**语义**（这段讲了什么、决策、未决项、下一步）由模型写；**坐标与令牌**（路径/版本/常量/64 位哈希、逐字保留的原文）由程序从原文抽取后附加。模型不需要、也不会看到令牌清单，更不需要转抄——0.0.5 曾要求模型把首条用户消息和一堆路径逐字抄进摘要，抄错即拒，实测连续 8 次拒绝后触发熔断；程序能生成的东西，就该由程序生成、由程序校验。

收尾缓冲只依据宿主 Todo 镜像中的 doing / in_progress；不凭 Agent 口头宣称。`automatic.phase=deferred` 和 `deferral` 显示已用步骤与截止时间；只有不同的宿主步骤消耗额度，状态查询不会刷新期限。第四步、2 分钟到期、达到必须整理阈值、任务结束或面板主动请求均结束缓冲。期限在下一工具/步骤边界检查，不中断正在执行的工具；不允许靠短暂降到 30 万以下反复领取缓冲。取消、路由变化或预设变化仍优先暂停。维护与原目标共用原有运行预算，不计工程进展。

维护期间使用 `forge_context {action:"evidence", paths:["lib/example.js"]}` 取得真实指纹。返回 path/contentHash/validity 及 verification；复制到 summary.evidenceRefs 后，预览/提交会重新核验。该入口只读，不执行 Shell 或 SQL，不返回文件正文；通用 Shell 的闸门保留。

统计的唯一主指标是 `hostMeasurement.measuredRequestReductionTokens = beforeTokens - afterTokens`，即同一路由的宿主完整请求净减少量；`reclaimedTokens` 是兼容别名。`automatic.measuredRequestReductionTokens` 是本轮已确认事务该差值之和。`gain.reclaimedTokens` 只供提交前正文收益估算，`receipt.shadowedTokenCount` 只是被替换可见节点的 heuristicTokens 合计，不扣摘要且不重复遍历祖先，两者均不称为实测回收。宿主读数来自 TokenMeter，也不等同于供应商精确账单。

`automatic.failureHistory` 保存本轮最多 8 条时间/步骤/原因/工具/动作/错误码，供 status 和面板查询；不保存通用 Shell 的命令参数。候选包含进行中或未开始的阶段时分类为 ongoing-stage，即使混有已完成任务也不会标成 closed-stage 或 stale-output；原有保护检查保持生效。
