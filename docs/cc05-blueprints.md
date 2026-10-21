# CC05 实测结论：施工图分层读取与精简版本

2026-10-08 · 对应工作包 CC05（taskId=182）。探针：`scripts/probe-cc05-blueprints.cjs`（11/11 步，`scripts/out/probe-cc05-blueprints.json`）。
构建 tsc 零错、tsup 成功。回归：cc01 24/24、cc02 28/28、cc03 exit 0、cc04 88/88。

## 交付面

| 文件 | 内容 |
|---|---|
| `src/blueprints.ts` | parseBlueprint / blueprintOutline / readBlueprint / digestOf+digestStale / revisionRefusals / BlueprintVault |
| `src/index.ts` | CC05 公开面导出 |

写回正文不直连文件系统：`vault.commit(plan, current, writer)` 由调用方注入 writer（引擎侧 `documents.*` 无写正文
RPC，原子替换属 CC08 集成接线），本包守住"先存旧版再写、失败标记 reverted"的次序。

## 设计决策与依据

### 1. 稳定 ID = 内容寻址，且与引擎解析器同构

workItemId 是表格行文本（`| CC01 | … |`），不是位置。解析表头严格对齐引擎 `lib/workitems.cjs` 的激活正则
`| ID \| 工作包 \|` / `| 工作包 \| 内容 \|`——**验收矩阵的 `| ID | 场景 |` 表不会激活任何一侧**（这是把守门
建立在错误解析上的前置风险）。探针对 original/restructured 两份文本做了**双解析器对拍**：引擎 `workItems()`
的 key 集合与本包 `parseBlueprint().workItems` 集合逐一相等，"兼容"是实测不是假设。

### 2. sectionId 按 heading 顺序编号（s1、s2…），配合 sourceHash 才有效

节 id 是内容哈希内的位置量；每个视图/摘要都携带 sourceHash，过期 id 可检测（digest 不匹配 → freshness=
'stale'）而不是静默错读。h1 也是 heading——文档标题是 s1，执行摘要是 s2（探针动态取摘要节 id，不硬编码）。

### 3. 守门三查（§9"删除任务、改变范围、降低验收要求走 replan"的可执行化）

- **work-item-ids-removed / added**：新旧 ID 集合必须完全相等。删工作包=改范围；新增工作包未经 replan。
- **deliverable-lost:\<ID\>**：每个工作包的"产物及完成条件"文本必须在新文中**原样存活**（移入历史节可以，
  改写措辞不行）。保守但诚实：hash 无法判断语义影响（§5），但文本消失是硬事实。

命中即 `PROTECTED_RANGE`（detail.refusals 列全查），越权变更导回 Forge replan。

### 4. A19 的三段防线

1. `plan(expectedHash)` 与当前文本哈希不符 → `STALE_SNAPSHOT`（detail 里 expected/current 两哈希可分辨），
   外部编辑者的内容不被覆盖；
2. `commit` 先把旧版（哈希+reason+时间）存入 vault 再调 writer → 旧版可查；
3. writer 抛错 → 异常上抛 + 该版本记录标记 `reverted`（尝试留痕可审计），磁盘原文未动（原子性是 writer
   契约）。

## A19–A20 的机器证据

**A19**：冲突拒绝（code=STALE_SNAPSHOT、两哈希不同）；干净提交后 versions=[v1(旧hash, reason)]、writer
恰好收到修订文本一次；失败写（writer 抛 'disk full'）→ commit 抛出、版本 reverted=true。

**A20**：重排版（工作包表打乱 + CC00/CC01 移入历史节 + 新增散文节）后 ID 集合不变；旧 digest 对新文本
freshness='stale'、digestStale=true；引擎解析器对拍一致；三种守门负例（删 CC01 行、改写 CC05 验收措辞、
私加 CC99 行）全部 PROTECTED_RANGE 拒绝且 check 命中预期项。删 CC01 行同时触发 ids-removed 与
deliverable-lost:CC01 双查——两道独立证据指向同一越权。

**read 分页**：CC01 工作包读取=表行+正文提及行；budgetTokens=40 下 2 页续读，拼合文本含完整验收列
（"不能为满足字数硬裁验收条件"的实证）；view=full 小预算首页即带 continuationHint；未知 id → INVALID_SPAN。

## 踩坑记录

1. **表头正则差一格就是另一张表**。本包最初的激活条件只查第一列 `| ID |`，验收矩阵（| ID | 场景 |）会被
   当成工作包表，A19/A20 行混入 ID 集合——守门与对拍全错。对齐引擎正则后以 `| ID | 场景 |` 为负例入探针。
2. **h1 也是 heading**。fixture 的 s1 是文档标题不是执行摘要；硬编码节号的断言炸在"读错节"而不是"解析
   错"，症状离根因一步远。修法：探针按标题匹配动态取节 id。
3. **readonly 契约不能原地改**。`VersionRecord.reverted = true` 只有 tsc 拦（tsup 不查类型，dist 照样构建、
   探针照样可能绿）；失败路径改为展开替换列表记录。再次印证"tsup 不类型检查"是本仓库的常驻陷阱。
4. **摘要预算是报告不是截断**。outline 的 withinBudget 只陈述事实（当前合成摘要 118 tokens，低于 800
   目标），不裁剪不补写——执行摘要由文档作者维护，本模块不生成内容。

## 未覆盖 / 移交后续

- writer 的真实接线（写回 pf_blueprints 指向的 Markdown 文件，含引擎侧授权检查）属 CC08 集成。
- 摘要失效后的自动重生成（digest 重建时机）由宿主适配决定，本包只提供 digestOf/digestStale。
- 版本库为进程内实现；跨进程持久化（daemon 侧或插件 data 目录）在 CC07/CC08 接线时落位。
