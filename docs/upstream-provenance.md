# 上游来源锁定与构建清单

日期：2026-10-07（Asia/Shanghai）
状态：**已集成、已重建、已回归**。全部数字取本机实测。

## 1. 上游仓库

| 项 | 值 |
|---|---|
| 仓库 | `https://github.com/Tyan66666/billion-context-dsh` |
| 本机检出 | `C:\Users\szou5\Desktop\code\work\billion-context-dsh-src` |
| 许可证 | MIT（首版选择性移植，必须保留许可证与来源署名） |
| 默认分支 | `main` = `241aaf2` release v0.2.26 |
| 内联内核 | `acp-kernel` 钉死 `0.0.63`（tsup `noExternal` 内联，绝不用 `^`） |

设计主文档第 2.2 节引用的三个提交已逐一核对存在：

| 提交 | 分支 | 作用 |
|---|---|---|
| `24345f7` | `2026-09-30_dsh-0.2-seam-port` | 移植到 DSH 0.2.0 seam line（issue #192） |
| `3994134` | `2026-10-04_pr196-review-fixes` | 当前用户提问硬拒（rule 16） |
| `e266622` | `2026-10-06_dead-transaction-span-check` | 写入前校验压缩跨度，防止碰撞批次砖掉会话日志 |

## 2. 集成结果

集成分支 `cc00-integration`，从 `main` 起：

| 步骤 | 结果 |
|---|---|
| `git merge 24345f7` | **exit 0**（无冲突） |
| `git merge e266622` | **exit 0**（无冲突） |
| `git merge 3994134` | **exit 1 → 已 `merge --abort`** |

最终落点：

```
HEAD   64c03ec54c4e105d8f5047be2d4e3f001b898b48
       "Merge commit 'e266622' into cc00-integration"
分支   cc00-integration
工作树 仅 dist/* 因重建而修改，源码树干净
```

### 2.1 `3994134` 为何没进

它是基于 **seam port 之前**的 `main` 写的，与 `24345f7`（同区域改动）冲突。它不是运行依赖，而是**保护语义的设计输入**：CC04 实现「当前真实用户输入保护」时应直接读该提交的规则与测试，而不是把它的补丁硬并进来。**未集成 ≠ 已忽略**——CC04 的验收条件里要能指出对应实现点。

### 2.2 seam port 带来的实质变化（已生效）

- 五个 seam 包 peer 范围：`>=0.1.5-alpha.1 <0.1.6-0` → **`>=0.2.0-rc.2 <0.3.0-0`**
- devDep 基线锁到 0.2.0-rc.2，lockfile 重生成
- **工具调用身份读取上移到消息级**：`toolCallIdOfResultEvent: message.toolCallId ?? source.callId`（0.2.0 的 result 载荷本身就是 tool-result 消息）
- 设置注册 seam 在 0.2.0 被移除（`installSection` → `SettingsForms`），降级为 warn-only-read
- e2e harness 重做（`registerDeepSeekProvider` + `StubSettings`，fake LLM 改说 Anthropic Messages SSE）

## 3. 构建清单

| 项 | 值 |
|---|---|
| `npm ci` | exit 0 |
| `npm run build` | exit 0（`tsup` + `tsc --emitDeclarationOnly`） |
| `dist/index.js` SHA-256 | `EDF25B391EEA2832505CB04377D5F5FCB3E814196035710913A0C42928C88F68` |
| `dist/index.js` 生成时间 | 2026-10-07 23:57:55 |
| 上游测试 | `npm test` exit 0 —— **tests 381 / pass 381 / fail 0**，用时 4.17s |
| 日志 | `scripts/out/integrate-upstream.log`、`scripts/out/upstream-tests.log` |

> **切换源码分支不能替代重新构建。** 上游 main、0.2.0 适配分支、事务校验分支的 `dist/index.js` Git 对象相同（构建产物由 dist-bot 单独提交、未同步），所以「源码已含修复」与「产物已含修复」是两件事。本清单以**重建后的 hash** 为准。

## 4. 重建配方（可复现）

```powershell
$r = 'C:\Users\szou5\Desktop\code\work\billion-context-dsh-src'
git -C $r checkout -B cc00-integration main
git -C $r merge --no-edit 24345f7
git -C $r merge --no-edit e266622
# 3994134 会冲突：它是 seam port 之前的分支，按 §2.1 处理，不并入
Push-Location $r; npm ci; npm run build; npm test; Pop-Location
Get-FileHash "$r\dist\index.js" -Algorithm SHA256
```

## 5. 复用边界（首版纪律）

1. **不直接安装 `billion-context-dsh`**，也不维护"上游分支拼接版"。集成分支只作**经核验的参照实现**。
2. 选择性移植：分块、搜索、恢复、事务与台账思路；`acp-kernel` 可复用其块结构，但**上游的提醒范围不构成最终写入授权**——写入授权由本插件的范围校验 + Forge/Memo 主记录决定。
3. 保留 MIT 许可证与来源署名。CC01 移植具体代码时，必须在文件头注明来源仓库、提交与文件。
4. 宿主升级后先跑格式/恢复探针，**不得仅放宽 `peerDependencies`** 就宣称兼容。
