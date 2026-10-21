# dsh-forge-context 0.0.6 安装说明

给收到 `dsh-external-dsh-forge-context-0.0.6.tgz` 的人看。跟着做大约五分钟。

## 它是什么，以及它不是什么

这是 DSH 的**上下文压缩后端替换件**：它接管官方的 `compaction-basic`，改成「模型只写语义，坐标与令牌由程序抽取附加，提交前做版本/范围/保护校验」。

**它不是装上就生效的独立插件。** 光安包不会有任何变化——必须在 preset 里把 `compaction-basic` 这一格换成它的名字。这是最容易卡住的一步，下面第 2 步专门讲。

## 前提

- DSH 内核 `>=0.2.0-rc.2 <0.3.0-0`。版本不匹配时 pnpm 的 peer 校验会直接拒装，那不是误伤，别硬装。
- 你的 profile 目录（通常 `~/.dsh/profiles/<名字>`）已经是 pnpm 结构，有 `package.json`。
- 动手前先备份 `package.json` 和你的 preset 文件。

## 第 1 步：装包

把 tgz 放到一个固定位置（之后别删，pnpm 会记住这个路径），然后在 profile 目录里：

```bash
cd ~/.dsh/profiles/<你的profile>
pnpm add file:/绝对路径/dsh-external-dsh-forge-context-0.0.6.tgz
```

确认装到的版本确实是 0.0.6：

```bash
node -e "console.log(require('@dsh-external/dsh-forge-context/package.json').version)"
```

## 第 2 步：在 preset 里接管压缩（关键）

打开你的 preset 文件（`cordis.patch.yml` 或 `cordis.yml`，取决于你的装配方式），找到插件列表里的 `compaction-basic`，只改 `name`：

```yaml
- id: compaction-basic                            # ← id 保持原样，别动
  name: '@dsh-external/dsh-forge-context'         # ← 只换这一行
```

同一份列表里再找 `tool-result-pruner`，把它关掉：

```yaml
- id: tool-result-pruner
  name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
  disabled: true                                  # ← 加这一行
```

**为什么必须关它**：forge-context 自己会把工具结果指针化（`result-N`）。官方 pruner 再裁一遍，两边抢同一批节点，表现为「压完体积没降」或节点对不上。

你有多个 preset（standard / ptc / minimal / cordis / 自建的），**每份都要改**，或者只改你实际在用的那一份。

## 第 3 步：重启并验证

改完 preset **必须重启 DSH**。插件在组装期 import 一次，不重启读不到新代码——漏这一步的人最多。

重启后分三层验证：

**① 包本身没问题**（在包安装目录里跑）：

```bash
cd node_modules/@dsh-external/dsh-forge-context
node check.cjs
```

应输出 8 个 `PASS` 与末行 `0.0.6 改动已入包: true`，退出码 0。它检查 6 项新行为在、2 项旧行为已消失。

**② 压缩后端真的被接管了**：会话里应该出现 `forge_context` 这组工具。拿不到，就是第 2 步的 preset 没生效。

**③ 阈值读数是新的**：调 `forge_context status`，`workBudget` 应该是：

```
limit 500000 · remind 300000 · autoTidy 350000 · preferTidy 400000 · stop 500000
targetLow 150000 · targetHigh 200000
```

六个值都是 1M 窗口的整数百分比（50% / 30% / 35% / 40% / 15% / 20%）。**`remind` 若显示 250000，说明跑的还是 0.0.5 或旧代码，回第 1、2 步查。**

## 行为速查（1M 窗口）

| 阶段 | 阈值 | 发生什么 |
| --- | ---: | --- |
| 提醒 | 300K（30%） | 提示准备整理，不干预 |
| 安排整理 | 350K（35%） | 没有进行中任务就自动开始；有的话最多拖 3 步 / 2 分钟 |
| 必须整理 | 400K（40%） | 不再延后 |
| 停止 | 500K（50%） | 不再自动发起，需从面板手动请求 |
| 目标 | ≤200K | 压到 200K 就停，不追求更低 |

维护期间会挡住写文件与 Shell，只放行只读检索和压缩本身——这是设计，不是故障。

## 回滚

```bash
cd ~/.dsh/profiles/<你的profile>
pnpm remove @dsh-external/dsh-forge-context
```

再把 preset 那两处改回去（`name` 恢复成 `@deepseek-ai/dsh-compaction-basic`，去掉 `disabled: true`），重启。

回滚不会丢历史：被压缩的节点仍在会话日志里，只是不在 surface 上。

## 排错

| 现象 | 原因 |
| --- | --- |
| 装的是 0.0.6，但什么都没变 | preset 没改（第 2 步），或改了没重启 |
| `check.cjs` 有 FAIL | 装的是旧包；用第 1 步的 `require(...).version` 复核 |
| 压完体积几乎没降 | `tool-result-pruner` 没关，两边在抢节点 |
| 拿不到 `forge_context` 工具 | preset 里的 `id: compaction-basic` 被一起改掉了；只改 `name`，`id` 必须保持 |
| 安装时 peer 报错 | DSH 内核版本不在 `>=0.2.0-rc.2 <0.3.0-0` |

## 这一版改了什么（相对 0.0.5）

1. **硬令牌改程序附加**：路径 / 版本 / 常量 / 64 位哈希由程序从原文抽取后写进摘要尾部，模型不再需要逐字抄。旧版要求覆盖率 80%，而实测 55/57 条里大量是噪声（方法名枚举、PID、`n:\n\n1.` 这类转义残片），连拒 8 次后触发熔断。
2. **`pinned` 改程序填**：首条用户消息的原文由程序从 `nodeTexts` 取，模型只回答「pin 哪个 seq」。旧版要模型逐字抄上千字，抄错即拒。
3. **`preview` 不再回显摘要全文**：只回收益估算、令牌计数与闸门结论。旧版每次回 12,000 字符，跑二十几次就是几万字符的纯噪声。
4. **阈值分母改为模型窗口**：说 30% 就是 300K，不再经过任何中间基数换算。旧版拿一个写死的 500K 当分母，再用 0.5/0.7/0.8/1.0 去凑绝对值，改一个数会连带歪掉整条线。
