# CC02 · 状态适配与保护

日期：2026-10-07（Asia/Shanghai）
状态：**已实现并实测**。结论取自本机 Forge 0.3.1-local.1 与官方 0.2.0-rc.2 的运行实例。
探针：`scripts/probe-cc02-state.cjs`（28/28 步）
报告：`scripts/out/probe-cc02-state.json`

## 0. 结论先行：设计书要的两个新接口，一个已存在、一个不该加

CC02 的任务书要求「Forge 新增只读 `task.contextSnapshot`」与「Memo 提供 `boundarySnapshot` 与退役状态只读入口」。实测两条都不必新建。

### 0.1 Forge：`task.sync` 已经返回了设计的全部四个要素

设计要求返回「版本化任务焦点、当前验收、相关证据和绑定修订」。引擎侧 `lib/runtime-api.cjs` 的既有方法：

```js
if(['task.bind','task.sync','flow.control','flow.tick'].includes(msg.method)) {
  const snapshot={...store.tasks.snapshot(projectId,msg.sessionId),bindingRevision:flow.state(msg.sessionId).bindingRevision};
  return {...snapshot,run:flow.state(msg.sessionId).run};
}
```

而 `TaskPolicy.list()` 的 SQL 已把 `revision, owner, activation_id, started, kind, criteria, evidence, progress, legacy, dependencies` 全部选出。故：

| 设计要的 | 现成来源 |
|---|---|
| 版本化任务焦点 | `focus.{task_id, activation_id, revision}` + `eventRevision` |
| 当前验收 | 焦点任务的 `criteria` |
| 相关证据 | 焦点任务的 `evidence` |
| 绑定修订 | `flow.state().bindingRevision`（`pf_session_bindings.revision`） |

**对真实运行实例的实调结果**（会话 `session-80b18c15…`，即 CC02 施工会话本身）：

```
projectId: 'ptfyr'   projectEventRevision: 30   bindingRevision: 1
focusTaskId: 179     criteria: ''               evidence: []   dependencies: []
runStatus: absent
```

`focusTaskId` 正确指回 CC02 自己（taskId 179）。**故不新增接口，直接读既有方法**——去改一个不在 git 下、且属宿主插件侧需重启才生效的树，收益为零而风险非零。

`capabilities.contextSnapshot` 因此也**不加**：一个不存在独立入口的能力位就是谎报。插件的 `supportsContextSnapshot()` 对现行引擎返回 `false`，并如实降级到 `task.sync`。

### 0.2 Memo：它不是 Service，而带内读法反而更准

`dsh-memo-recall/lib/index.js` 末尾只有 `export default { name, inject, apply }` — **纯 cordis 插件，运行期没有可调服务**。要提供 `boundarySnapshot` 就得给它加服务，属宿主插件侧改动（需重启 App 才能生效）。

而带内读法已经满足设计意图，且更准：

```js
// boundaries.js —— 唯一写入者。只保留 boundaryKey 匹配的那一个节点，其余就地退休。
export function reconcileMemo(session, key, text) { … }
function retire(session, seq) { session.append('user/message', {
  content:[{type:'text',text:'此处的旧记忆快照已失效。'}],
  source:{kind:'memo-recall-retired', form:'retired'} },
  {surfaceOp:{op:'replace',startSeq:seq,endSeq:seq}, sourceEventSeqs:[seq]}) }
```

**所以「表面上仍生效的 `memo-recall` 节点」本身就是已确认边界**，退休是在带内以 replace 表达的。这比调一个 API 更符合设计 §4.3 的「优先用已提交事件关联阶段」，而且离线也成立。

## 1. 快照契约：三态而非 null

设计 §5：「空值、未知值和服务不可用分别表达，不能都解释成'没有工程'」。故 `Field<T>` 只有三种：

| 态 | 含义 | 典型来源 |
|---|---|---|
| `known(value)` | 来源回答了，值在此 | 引擎正常回包 |
| `absent` | 来源回答了，答案就是"没有" | 引擎在跑但该会话未绑定工程 |
| `unavailable(reason)` | 来源**没回答** | 引擎离线、协议不符、作用域拒绝 |

把后两者并成 `null` 就会犯 A23 点名的错：把"引擎离线"读成"没有工程"。

快照另带 `logTailSeq`、`replaceGeneration`、`surfaceHash`，使一次提交能证明期间表面没被偷换（§6.1 第 3 步）。

## 2. 保护集合（§4.2）

每条保护都带理由，因此可以复核、也可以回答"为什么还留着"：

`system-head` / `latest-user-input` / `instruction` / `memo-snapshot` / `recent-tail` / `open-tool-exchange` / `unknown-source` / `user-pinned`

两条要点：

- **无法归类的来源一律先保护。** 过度保护的代价是漏压缩，保护不足的代价是丢数据。
- **「最近一条真实用户输入」不能按"表面上最后一条 `user/message`"取。** Memo 快照与 runtime-context 注入同样是 user 角色；实测中 Memo 注入后 `staleAgainstUserInput` 为 `false` 而 `staleAgainstSurface` 为 `true`，正说明两者必须分开判。
- 尾部窗口「向外扩展到完整工具调用边界」直接复用 CC01 已实测的 `toolPairingBalancedBefore`，不另写近似实现。

## 3. 阶段索引与证据有效性

`finished` **只由 `done` 一个状态推出**，绝不来自位置、新旧或 Agent 的叙述；`blocked/paused/cancelled/skipped` 单列 `halted` 且不可折叠成裸摘要（§4.2：它们不等于通过验收）。阶段 id 直接用宿主标签里的 `#seq`，保证摘要之后还能对回同一任务。

A18 的证据判定分四态：`current` / `expired` / `unreadable` / `unhashed`。过期一律表述为**需复核**——设计明说 hash 比对不能判断语义影响，故既不静默通过也不判为失败。

依赖图在带内镜像里并不存在，故明确回 `unavailable` 而非空数组；真正来源是 §0.1 的活快照。

## 4. 实测结果

| 用例 | 实测 |
|---|---|
| A06 六项只有一项 doing | 分类 `{finished:1, current:1, upcoming:3, halted:1}`；模拟把全部改成 done → 报出 `[2,3,4,5,6]`，`haltedPreservedAfterUpgrade:false` |
| A07 第一项验收后 advance | 焦点 `#2 → #3`、`idsPreserved:true`；声明预期推进 `[2]` 后 `falselyCompleted:[]` |
| A08 用户输入后建立 pending | 仅 Todo 写入 → `staleAfterTodoOnly:false`；真实用户消息 → `true`；**Memo 注入 → `false`**（但 `surfaceStaleAfterMemo:true`） |
| A09 中途修改要求 | 同上机制；关键判据是"仅建立 Todo 不替换用户要求"（§4.3） |
| A10 Memo 退役 | 退役前 `memo:{known, boundaryKey:'bk-cc02', seq:5}`，保护理由 `['memo-snapshot','recent-tail']`；退休后 `memo:absent`、`retiredSeqProtectedAfter:false`、节点已离表面 |
| A18 hash 变化 | 四态各一：`current` / `expired` / `unreadable` / `unhashed` |
| A23 四格降级 | `noManifest`→`unavailable`；`oldProtocol`→`unavailable: engine speaks protocol 1`；`deadPort`→`unavailable: engine unreachable`；**`scopeRefusal`→`unavailable: task.sync refused: FORBIDDEN`** |

### 4.1 探针自身的两个假绿（已修，留证以免重犯）

1. **A23 前三格原本测的是真引擎。** `candidateDataDirs()` 的回退链会顺着 `DSH_PROFILE_DIR` 找到本机真实引擎，于是"空目录"与"旧协议"两格报 `known`。回退行为本身正确，但那两格没测到它们声称的东西。
2. **"死端口"那格更糟：我传了 `fakeFetch`，它无视 URL 恒返回成功**，于是死端口"连通"了。死端口必须用真 fetch 才可能失败。

修法：三格在候选链被隔离（临时清空 `DSH_PROFILE_DIR`/`PF_DATA_DIR`）的条件下运行，死端口改用真 fetch。**不修的代价是把三条假证据记进报告。**

### 4.2 一处语义缺陷（已修）

`falselyCompleted` 原名下只认"新增为 done"，于是在 A07 的**合法 advance** 上也报警。改为接受一份"本次授权的推进"集合：A06 不给预期 → 报出全部越权；A07 声明 `[2]` → 报空。一正一反才构成判别力。

## 5. 未决

1. `capabilities.contextSnapshot` 未加，理由见 §0.1；若日后确需独立入口（例如要一次取回跨任务的证据图），再加并同时提供方法，不做只有旗标没有实现的握手。
2. Memo 侧无服务可调属现状而非缺陷；若日后 Memo 版本引入 `memoBoundary` 服务，`readMemoBinding` 应改为优先调用、带内读法留作降级。
3. `criteria` 为空字符串时当前映射为 `known('')` 而非 `absent`——引擎确实回答了"空"。若下游需要区分"字段缺失"与"字段为空"，需在适配层再分一档。
