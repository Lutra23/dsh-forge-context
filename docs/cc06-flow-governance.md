# CC06 实测结论：心流接入与既有压缩冲突治理

2026-10-08 · 对应工作包 CC06（taskId=183）。探针：`scripts/probe-cc06-flow.cjs`（12/12 步，`scripts/out/probe-cc06-flow.json`）。
tsc 零错、tsup 成功；引擎侧测试 task-policy+reliability 22/22；插件回归 cc01 24/24、cc02 28/28、cc03 exit 0、cc04 88/88、cc05 11/11。

## 交付面

| 文件 | 内容 |
|---|---|
| `src/pressure.ts` | A21：readPressure 三态计量、分母扣减（窗口−输出预留−安全余量）、55/70/85 阈值带、ReminderGate 去抖 |
| `src/flow-guard.ts` | A22：capacityVerdict 三态裁决（pause-flow / observe / continue）+ resumePolicy 无自动恢复声明 |
| `src/bypass.ts` | §10：五特性（compaction-driver / layered-compact / text2img / file-diff / output-ladder）旁路策略 |
| `dsh-project-forge/lib/flow-store.cjs` | 引擎侧 +1 行：tick 的 `input.capacity` 分支（容量保护暂停，原因由调用方携带计量数字与来源） |

## 关键实测结论

### A21（换模型/窗口、计量缺失、超大输出）
- 计量三态：窗口未知 → `unavailable`（reason 含 "not reliably known"，**不假设 1M**，也不据未知暂停——
  capacityVerdict 对 unknown 返回 observe）；计量缺失 → unavailable 带来源；窗口被预留吃空（8500 < 8192+425）
  → unavailable "leaves nothing"。
- 分母：`PressureReading.effectiveBudgetTokens` 记录实际扣减后的预算，readPressure 与 effectiveRatio 共享
  同一数字（修掉了默认值双源——自定义预留的调用方曾会得到读写不一致的比率）。
- 阈值带：0.5→ok、0.6→remind、0.75→prefer-tidy、0.9→capacity；**达到比例不删除任何内容**，stage 只命名建议。
- 提醒门（七步序列实测）：同快照只提醒一次（9 步后仍沉默）、换快照但步距<4 沉默、步距≥4 提醒、
  **换路由直接重臂**（A21 重新计量语义）、ok 带永不提醒。

### A22（心流停止/预算耗尽/反复整理）——真 FlowStore + node:sqlite
- 压缩工具步骤计入 `steps`（compact→1、search→2），`stalls` 不动；
- 收尾无进展链 stalls [0,1,2] → 第三次 paused（"连续收尾无任务进展"），整理不重置停滞；
- paused 后再 tick（模拟压缩成功后）→ `continue:false`、状态不变——**结构性不自动恢复**；
- 新容量分支：`tick({capacity:'容量保护：压力 90% ≥ 85%（来源 probe-meter…）'})` → paused + 原因保留计量
  数字与来源 + `capacity:true` 标记；
- 预算门（maxSteps=1）原样工作（budget:true）。

### A23 补充（降级主测在 CC02 a23）
- **无静默模型回退**：Forge 引擎在无 authored summary 且无 llm 时抛 `ENGINE_UNAVAILABLE`，不悄悄调模型。

### A24（同时安装）
- **双向注册实测**：stock→ours 与 ours→stock 两种顺序，`ctx.get('compaction')` 最终都是 ForgeCompactionEngine
  （offerAuthoredSummary 存在）——"新适配器接管该预设 compaction 服务，原版作为回退选项"的注册序无关性证明。
- **不二次裁剪**：压缩 shadow 2 块后，新候选列表零回流、surface 零残留（onSurface=false 结构性排除）。
- **旁路矩阵四态**：锻造+绑定 → 五特性全 bypass；锻造未绑定 → observe；其他预设（nova）→ inherit（原样）；
  预设未知 → observe（§10 observeOnly 兜底）。每个裁决带原因字符串。

## 踩坑记录

1. **Field 判别联合不能手工剥壳**。探针把 `readPressure(...).value`（PressureReading）当 Field 传给
   capacityVerdict，判别 state 丢失后落到 `effectiveRatio(undefined)`——运行时崩在 windowTokens，离语义
   错误两层远。三态值要么整传，要么用类型收窄。
2. **tick 的 stopping 是幂等键**。`input.stopping === r.last_stop` 直接跳过（防同轮重复收尾）——探针三次
   传同一个 'end' 根本走不到 stall 累计，结果全是 continue:false 但 status=running 的"假死"。收尾轮次必须
   各带不同的 stopping 值。
3. **自己写的阈值算术先自己算一遍**。"窗口 10000 扣完应该空"——8192+500=8692 < 10000，剩 1308 合法 known。
   断言挂在错误的预期上时，探针会忠实地报错给你看，但读错方向就会去改正确的实现。
4. **ReminderGate 的闸门是组合不是叠加**。原实现把"同快照沉默"与"步距≥4"写成两个独立 if，漏了"换快照但
   步距不足"的组合（误提醒），还把"路由变化豁免步距"丢了。正确式：`routeChanged || (snapshotChanged && gapOk)`。
5. **Electron 测试命令必须带 ELECTRON_RUN_AS_NODE=1**。裸 `& exe -e` 会拉起 GUI 进程（本次已 kill 干净）。

## 引擎侧改动的装载说明

`flow-store.cjs` 的 capacity 分支属引擎侧文件：**daemon 侧生效需正常关闭后由下次调用自动拉起新版**
（`/rpc shutdown` + X-Forge-Key，见 dsh-plugin-ops）；探针直接 require 源码已验证行为。宿主桥把
capacityVerdict 的 pause-flow 结果接到 tick 的 `input.capacity` 属 CC07/CC08 接线。

## 未覆盖 / 移交后续

- 旁路策略的真实接线（token-optimizer 五特性按会话生效）属 CC08 上线阶段，observeOnly 先行（§14）。
- 压力计量的宿主数据源（tokenMeter → readPressure 的桥）与路由窗口获取在 CC07/CC08 接线时落位。
- A21 的"超大输出预留"以 DEFAULT_OUTPUT_RESERVE_TOKENS=8192 表达；真实输出预算接入后由调用方传实际值。
