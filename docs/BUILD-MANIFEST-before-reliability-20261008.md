# 构建清单 · @dsh-external/dsh-forge-context

生成于 2026-10-08（CC08 前半段交付）。本清单对应**当前工作区产物**，不是已安装版本——
上线段（junction 安装 + 重启 App）完成后应复核"实际加载版本可核对"一栏。

## 版本指纹

| 项 | 值 |
|---|---|
| 插件版本 | 0.0.1（package.json） |
| 源码树 hash | `0873bcb034a8749eaebd9084f87e14c8c8fc002d3b7c2c37cc4299c6f1b43322`（src/ 23 个 .ts，逐文件 sha256 后按路径序合并再哈希） |
| dist hash | `46fb183494df44f6b79989204b1c3a8009488a7d9f5d43b6b2664c5b18cec4c4`（dist/index.js，tsup 构建 81KB+） |
| 依赖锁 hash | `0ecbf1c25192d61cf4b50df7444ca3baaa46cc0011076440b555d3f971468d60`（package-lock.json） |
| 宿主内核 | DSH 0.2.0-rc.2（asar 实测 seam 版本） |
| peerDependencies | cordis ^4.0.1；dsh-compaction / dsh-llm / dsh-session / dsh-session-format-v3-to-v4 / dsh-token-meter ≥0.2.0-rc.2 <0.3.0-0 |
| 声明范围 | 无全局 bundle.patch——仅经 nova-forge 预设行组装（§2.1 锻造预设限定） |

## 组装面

- `preset.patch.yml`（dsh-project-forge）：compaction 组的 `compaction-basic` 行已换成
  `@dsh-external/dsh-forge-context`（引擎 default export 同构接管）；`tool-result-pruner` disabled。
- 宿主侧接线（dsh-project-forge，重启 App 生效）：`lib/index.js` 装配 `installHostTools`；
  `lib/host-tools.cjs` 注册 forge_context / forge_blueprint；`lib/context-panel.cjs` 动态 import
  本包（失败不缓存，装好即用）；`lib/runtime-api.cjs` 含 `documents.rewrite` 与独立窗口降级。
- 引擎侧（daemon 重启生效）：`lib/flow-store.cjs` tick 的 `input.capacity` 容量分支。

## 测试报告（本机隔离验证，合成数据）

| 套件 | 结果 |
|---|---|
| probe cc01-commit | 24/24 · A01 事务真跑 committed |
| probe cc02-state | 28/28 · A06–A10/A18/A23 |
| probe cc03-history | exit 0 · A11–A13 |
| probe cc04-tools | 88/88 · A14–A16 |
| probe cc05-blueprints | 11/11 · A19–A20（引擎解析器对拍） |
| probe cc06-flow | 12/12 · A21–A24（真 FlowStore） |
| probe cc07-panel | 4/4 · A25 三层 |
| probe cc08-ship | 2/2 · 工具端到端 committed+confirmed、pin 约束、CRLF 哈希合同、部署面断言 |
| tsc --noEmit | exit 0 |
| dsh-project-forge 引擎测试 | 37/37（native-panel/task-policy/reliability/bridge/handoff/engine-compatibility） |

A01–A25 全部 25 行验收在探针内有机器断言；效果指标（§13 的 30% 下降目标）需上线后按真实路由对照统计，
本清单不虚报。

## 装配机制（2026-10-08 上线段考古修正，asar 实证）

宿主 `@deepseek-ai/dsh-app-boot` 的 `profile-resolution-bootstrap.js` 在全进程安装 **ResolutionRouter**
解析拦截，本包的双链路由前提：

- **链 A（compaction 行，preset 组装）**：`resolveBundleDir` 双锚点 → profile node_modules 物理命中
  junction（逻辑路径）→ dist 在 profiles 树内加载 → `routeScoped`（profile 层）→ dist 的
  `@deepseek-ai/*` 裸名无 profile 前缀内物理候选时 interception 到 asar installation 条目。
- **链 B（context-panel.cjs / host-tools.cjs 动态 import，linked 层）**：dsh-project-forge 仓库在
  linkedRoots（profile junction 的 realPath）内 → `routeLinked` ③`readPeerNames`（peers 声明命中）
  或 ④物理候选 → dist realpath 归一到 `…\dsh-forge-context`（linkedRoot）→ 它自己的 peers 名单
  把 `@deepseek-ai/*` interception 到 asar。
- **Node 解析对 junction 一律 realpath 归一**（CJS require 与 ESM import 同语义，实验钉死）；
  probe 的 ensureForgeContextShim 位置（FORGE_ROOT/node_modules）不是探针便利，是链 B 的必要环节。

## 上线装配（已完成，2026-10-08）

五件套 + 备份，全部落盘并经 `scripts/verify-deployment.cjs` 25/25 断言：

1. profile junction：`~/.dsh/profiles/desktop/node_modules/@dsh-external/dsh-forge-context` → 源仓库
   + profile package.json `link:` 依赖（installedProfilePackageNames 登记）。
2. forge 侧 junction：`dsh-project-forge/node_modules/@dsh-external/dsh-forge-context` → 源仓库
   （cc08-ship 的 re-export shim 转正，单一事实源）。
3. 声明：dsh-project-forge/package.json peerDependencies 加 `"@dsh-external/dsh-forge-context": "*"`
   （闭包 BFS 进 entries + routeLinked readPeerNames 前提）。
4. peers 补漏：dsh-forge-context/package.json 补 `@deepseek-ai/dsh-compaction-basic`（dist 实际
   import 它而原声明遗漏——router 语义下即断链，部署断言抓到）。
5. seam shim 清理：`dsh-forge-context/node_modules/@deepseek-ai`（probe 生成物）删除，链 A 让位
   asar interception。⚠️ 每次跑 cc* probe 会重建，跑完需删再复跑 verify-deployment。
6. 备份：profile package.json 与 preset.patch.yml 各留 `.bak-20261008-113924`。

## 上线后记（2026-10-08 下午，压缩验收段）

- **isolate 障碍与修复（b812–b816）**：官方 preset 把 compaction 组 `isolate: compaction: true`（与官方
  cordis preset 逐字一致），引擎服务只在本组 fiber 域可见，根 context 的 `ctx.get('compaction')` 为空
  → compact 报 ENGINE_UNAVAILABLE（probe 自装配 ctx 未暴露此坑）。修复：引擎构造时在 isolate 域内把
  自身注册进 `getSharedPanelService()` 进程单例（dispose 清槽），host-tools 的 compact 分支加单例
  fallback（ctx.get 优先保留）。单 owner 红线不变。**修复需重启 App 生效**（dist 变更）。
- **洗库事故与救援**：cc07 探针的 removeForgeContextShim 递归删除穿透部署 junction，源仓库被洗
  （69 追踪文件仅 10 幸存）。Forge Rollback 不做磁盘重建（账本视角无差异），**直读引擎 SQLite
  （file_state+blobs，gzip 压缩快照）59 文件全数救回零失败**；npm install + tsup 后 dist 哈希逐字节
  复现。防御：probe ensure/remove 加 isSymbolicLink 守卫（b818–b820）。详见 DSH工程档案日记。
- **依赖锁哈希过期**：重装后 package-lock.json 重新生成，版本指纹表的锁哈希（0ecbf1c2…）已不代表
  当前文件，下次修订清单时刷新（npm install 的确定性由 package.json devDeps 锁定，无实质风险）。
- **回归**：恢复后 12/12 探针绿（cc01×5/cc02/cc03×2/cc04/cc05/cc06/cc08；cc07 因部署 junction 常在
  与其"包缺席"场景冲突，留待去 junction 环境如回退演练窗口）；verify-deployment 25/25；tsc 零错。

## 上线待办（剩余，需主人在场）

1. 正常退出并重启 App（宿主插件侧组装期 import 一次，无热重载；**会中断所有会话包括执行中的 Agent**）。
2. 重启后核对：工具面出现 forge_context/forge_blueprint；内嵌施工图面板有"上下文"标签；预设 compaction
   owner 为本包引擎（无双重注册告警）。
3. 新建合成会话做上线验收（压缩→重启→恢复）。
4. 回退演练：恢复 preset 行（`.bak-20261008-113924` 或 Forge Rollback b807/b808）与 junction 删除后
   重启，确认官方宿主仍能加载已压缩会话（§14 回退门槛）。

## 已知限制（如实）

- 压力计量数据源（tokenMeter→readPressure 桥）未接线：status/面板如实显示"未接线"。
- request-summary 的送达（安全点 followup）未接线：队列语义已验证，面板可请求/取消。
- token-optimizer 五特性旁路为策略层（bypass.ts），真实接线按 §14 observeOnly 渐进，属上线后增强。
- A21 的输出预留用默认 8192 常量，真实输出预算接入后由调用方传值。
