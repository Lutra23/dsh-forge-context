# 0.0.5 升级说明（面向 0.0.3 用户）

产物：`dsh-external-dsh-forge-context-0.0.5.tgz`
（253859 B / 36 文件，SHA-256 `8065C1651A69BC39DAEE7D67F4DEE9510D262BC5EEC8C8B8B1EBA42F56D2675B`）

**只修失败路径，成功路径行为不变。** 0.0.3 能压的会话，0.0.5 一样能压。

## 三条修正

### 1. 配对评估失败现在分病因（原来一律 `INVALID_SPAN`）

| 病因 | 新错误码 | 出路 |
|---|---|---|
| seq 不在当前 surface 上 | `STALE_SNAPSHOT`，detail 带 `offSurface` | 重新取 candidates |
| 两端都在面上但仍抛（孤儿工具结果） | `INVALID_SPAN`，detail 带 `orphanAt` | 把范围往里缩，别重试同一候选 |

> 高频误解澄清：候选里看不到 `tool/call` 是**正常的**。session surface 只承载消息层
> （`user/message`、`assistant/message`、`tool/result`），`tool/call` 是纯日志事件、不进 surface。
> 别再"补 tool-call"，那不是解不开的原因。

### 2. 手填 `sourceSeqs` 与签发候选对账，并直接报差集

原来只回两串完整数字。现在：

```
提交的 sourceSeqs 与签发候选不一致；2 项多出（17,19），1 项缺失（735），顺序被打乱。
多出的 seq 往往已不在 surface 上——补 tool-call 解决不了它。
```

detail 里带 `extra` / `missing` / `reordered` 与 `hint`。

标准姿势：**把 `sourceSeqs` 整个省略**，只传 `candidateId` + `snapshotId` + `operationId`，
插件用签发时记下的那份自动回填。确实要改范围就用 `candidates` 新签发一个候选，不要手拼。

### 3. 同一类校验连续拒绝会熔断

零写拒绝不计失败预算（这是对的），但也因此永不叫停。现在同一错误码**连续 4 次**即暂停，
理由里直说"改用新签发的候选，若仍失败则重启会话；重复提交同一候选不会通过"。

## 安装

替换 `node_modules/@dsh-external/dsh-forge-context`，**重启 App**（宿主插件组装期 import 一次）。
peer 依赖不变。

## 自检

插件目录里应有随包脚本 `check-005.cjs`，直接跑：

```
node check-005.cjs
```

必须输出 `0.0.5 修正已入包: true`（六项探针全 PASS，退出码 0）。

**为什么不是 `grep 中文`**：esbuild 会把中文转成十六进制转义形式写进 dist，
直接搜原文会 0 命中——那不是没打进去，是观察姿势问题。脚本内已处理这一层，
并且用 `String.fromCharCode(92)` 拼反斜杠，避免在 shell / JS 字符串 / 正则 三层转义里各错一次。

## 回滚

重装 0.0.3 tgz 并重启。账本与摘要 schema（`SUMMARY_SCHEMA_VERSION=1`）未变，无数据迁移。
