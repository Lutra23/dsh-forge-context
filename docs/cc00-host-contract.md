# CC00 · 宿主契约与唯一提交路径

日期：2026-10-07（Asia/Shanghai）
状态：**已实测**。所有数字与形状取自本机安装的官方 DSH 0.2.0-rc.2，不取自文档或记忆。
探针：`scripts/probe-capabilities.cjs`、`scripts/probe-transaction.cjs`、`scripts/probe-log-shape.cjs`
原始报告：`scripts/out/probe-transaction.json`、`scripts/out/probe-log-shape.json`

运行方式（唯一可用的加载姿势——seam 包在 `app.asar` 内，普通 pwsh 看不见）：

```
ELECTRON_RUN_AS_NODE=1 "D:\DSH\DeepSeek Harness.exe" --expose-internals <script>
```

## 1. 宿主身份

| 项 | 实测值 |
|---|---|
| 应用 | `D:\DSH\DeepSeek Harness.exe`，FileVersion 0.2.0-rc.2 |
| 内核路径 | `D:/DSH/resources/app.asar/dsh`（asar 内，pwsh 不可读） |
| Node / Electron | 24.18.1 / 44.0.0 |
| `@deepseek-ai/*` | 全部 0.2.0-rc.2（session、compaction、llm、tools、token-meter、session-projection、session-format-v3-to-v4、agent-loop、agent、agent-preset、settings、system-prompt、app-boot） |
| cordis / loader / schemastery | 4.0.4 / 1.0.5 / 3.18.4 |

## 2. 能力面

**`KNOWN_SESSION_EVENT_TYPES`：58 项。** 与本次直接相关的：

- 压缩四件套：`compaction/start`、`compaction/summary`、`compaction/end`、`compaction/prune`
- 消息：`user/message`、`assistant/message`、`system/message`、`developer/message`
- 轮次：`turn/start`、`turn/end`、`step/start`、`step/end`
- 工具：`tool/call`、`tool/result`、`tool/ptc-dispatch*`
- 其它：`todo/write`、`agent-preset/selected`、`request/context`、`request/header`、`goal/change`、`workspace/changes`

> **没有 `forge-context/*` 或任何插件命名空间的事件类型。** 设计 §6.2「禁止直接追加 forge-context/* 自定义事件」由此确证：插件的持久事实必须搭官方 `compaction/*` 或消息事件承载。

**`Session` 表面 API：** `append`、`deriveMessages`、`deriveEventMessage`、`eventAt`、`snapshotEvents`、`surface`、`seq`、`id`、`isOwnSeq`、`ownEvents`、`requestContext`、`requestHeader`、`toolHistory`。

**`dsh-compaction` 导出：** `CompactionEngine`、`CompactionId`、`ManualCompactionError`、`compactCheckpointSource`、`isCompactCheckpointSource`、`toolPairingBalancedBefore`、`toolPairingBalancedAfter`。

> 0.2.0 起 checkpoint source 有官方一等公民 API（`compactCheckpointSource` / `isCompactCheckpointSource`）。**CC01/CC02 不得自写 `source.plugin === 'compact'` 谓词**——那正是上游 issue #168 记录的历史残留。

**`dsh-session-format-v3-to-v4` 导出：** `releasedV4SessionFormatCodec`、`restoreReleasedV4Artifact`、`assertV4RowAdmission(row, knownEventTypes)`、`assertReleasedV4Header(header)`、`assertReleasedV4Relationships(artifact, knownEventTypes)`、`RELEASED_V3_EVENT_TYPES`。

## 3. 五道门：一个载荷到持久事件之间的全部关卡

这是 CC00 最贵的一课。`append` / `codec.encodeEvent` / `deriveMessages` / `assertReleasedV4Relationships` / **`new Session(id, events, header)` 播种校验**是五个互相独立的校验面，**它们并不一致**。探针前三轮分别被其中三道不同的门作废，每轮都以为在测内核、实际在测自己的 bug。

因此：**任何持久写入形状，必须一次过全部五门才算可写。**`scripts/probe-transaction.cjs` 的形状矩阵就是为此存在的，且 fixture 从矩阵胜出项自动取材——写死猜测形状的探针只会测出自己的 bug。

## 4. 可写形状矩阵（4 类型 × 6 写法 × 5 门）

| 事件类型 | 唯一可写形状 |
|---|---|
| `system/message` | `{ turn, step, message }` |
| `user/message` | **消息本体（裸）** |
| `assistant/message` | `{ turn, step, message, stream, usage }`，且 `message.source` 必须是带 provider/model 的完整 model source |
| `developer/message` | `{ turn, step, message }`，且 `message.source` 需 producer-owned |

关键反例（都是真跑出来的）：

| 写法 | 结果 |
|---|---|
| `assistant/message` 裸消息 | `append` 过、`encodeEvent` 过、**`deriveMessages` 抛 `Cannot read properties of undefined (reading 'content')`** |
| `assistant/message` `{message}` | 关系门拒：`does not match an open turn and step` |
| `assistant/message` `{turn,step,message}` | 五门前四门全过，**播种门拒：`message must have model source`** |
| 同上 + `source{kind,provider,model}` | 播种门再拒：`has invalid settlement fields` |
| `user/message` 包一层 `{message}` | `format v4 message requires a producer-owned source kind`（根因是 source **丢失**，不是 kind 名称） |
| `system/message` 缺坐标 | `turn must be a non-negative safe integer` |

**时序硬约束：`compaction/*` 必须命名"仍打开的 turn"。** 先关 turn 再压缩，关系门直接拒 `compaction/start does not match the open turn`，整份日志失去可恢复性。压缩在真实宿主里本就发生在 turn 内的 step 中——fixture 必须如此构造。

## 5. `source.kind` 准入

实测 9 种 kind 在 `user/message` 路径**全部通过三门**（append / encode / seed）：

`user`、`compact-checkpoint`、`runtime-context`、`plugin:dsh-forge-context`、`plugin:acp-nudge`、`forge-context`、`memo-recall`、`model`、`system-prompt`

结论：该路径上 **kind 字符串本身不受白名单限制，受约束的是 source 必须存在**。插件可以用自己的命名空间，但按上游 §16 的既有结论，持久写入应发 **producer kind（`plugin:<name>`）**，不发表旧 wrapper 形状。

## 6. 真实日志形状（宿主自己写出来的）

取自本机真实会话 `session-d717947c…`：162 帧 zstd、302 行、0 解析错误，官方解码链通过、header version 4。

`assistant/message`：

```json
{ "type": "assistant/message", "seq": 19, "time": …, "surfaceOp": "append",
  "data": { "turn": 1, "step": 1,
            "message": { "role": "assistant", "id": …, "content": [...],
                         "source": { "kind": "model", "provider": "newapi", "model": "…",
                                     "replayState": { "response": {...}, "blocks": [...] } } },
            "stream": [ … 数组 … ],
            "usage": { "inputTokens": 5466, "outputTokens": 1091, "totalTokens": 27421, "cacheReadTokens": 20864 } } }
```

`system/message` 为 `{ turn, step, message }`；`user/message` 为裸消息。**合成 fixture 只能证明宿主接受什么，真实日志才能证明宿主写出什么——两者在 `assistant/message` 上确实分歧过。**

## 7. 唯一提交路径（已定案）

一次压缩 = 四步追加，全部在**同一打开的 turn 内**完成：

```js
const compactionId = CompactionId(randomUUID())

1. session.append('compaction/start', { compactionId, turn })
2. session.append('compaction/summary', {
     compactionId,
     summary,                                   // ContentBlock[]
     shadowedRange: { start, end },             // 解析后的边界，非请求边界
     shadowedSeqs: [ … ],                       // 实际被遮蔽的表面序列
     shadowedTokenCount,                        // 必须用宿主的 flat-4 计价口径
     provider, model,
     rawOutput,                                 // 自定义台账字段只准塞这里
   })
3. session.append('user/message',
     createUserMessage({ content: summary, source: compactCheckpointSource(compactionId) }),
     { surfaceOp: { op: 'replace', startSeq, endSeq },
       sourceEventSeqs: [ …shadowed ] })
4. session.append('compaction/end', { compactionId, turn })
```

补充规则（上游已验证 + 本次实测一致）：

- 写入前先校验边界（`start > end`、两端 `eventAt` 存在）——否则会留下悬空 `compaction/start` 与孤儿 summary。
- 任一步在 `compaction/start` 之后抛出，必须补写一条补偿 `compaction/end`，日志不得持有悬空 start。
- surfaceOp 只发一种方言：`{ op:'replace', startSeq, endSeq }`（三键严格校验，四键两种方言都失败）。
- 自定义字段（tier/lineage/verifiedReadings 等）**只能**进 `rawOutput`，不得作为 `compaction/summary` 顶层成员。

## 8. 实测结论

| 项 | 结果 |
|---|---|
| 四步事务写入 | 全部成功（seq 7/8/9/10） |
| 活动会话表面替换 | 原文 U1/A1 被遮蔽，checkpoint 可见（`kind: compact-checkpoint`） |
| 格式门 | 11/11 行通过 `encodeEvent` |
| 关系门 | `accepted` |
| 物理 JSONL 往返 | `restoredEventCount: 11`（含一条真实形状的 assistant/message） |
| 重启恢复 | `messagesEqual: true`、`summaryVisible: true`、`originalsHidden: true` |
| **失败前缀** | **keep=0…11 全部 ok**——该日志任一截断点都能被官方解码器接受并重新播种 |
| 形状矩阵终值 | `system/message` = coords+wrapped；`user/message` = bare；`assistant/message` = **coords+wrapped+settled**；`developer/message` = coords+wrapped+settled |

失败前缀全绿的含义：本事务的**每一步都是可恢复的**，不存在"写到一半就砖"的前缀。这是 CC01 敢于按此路径实现的依据，也是 A04 用例的基线。

## 9. 未决与风险

1. **同一工具调用自身新增的日志节点**尚未实测如何从"无关变化"判定中排除（设计 §6.1）。CC01 的范围校验必须处理，不能因工具一写就永远拒绝。
2. **并发/重入**：`session.append` 不可重入（上游 §8 实证）。本探针是单写者串行执行，未覆盖 `session/event` 回调内写入。
3. **崩溃点**：失败前缀覆盖的是"日志被截断"，不是"进程在 flush 中途被杀"。真实 `append`/`flush` 的原子性边界仍需 CC01 用真宿主验证。
4. `developer/message` 的可写形状已测出，但本插件**不需要**写它（设计 §6.2 禁止 pre-step 写 developer/message），仅作记录。
