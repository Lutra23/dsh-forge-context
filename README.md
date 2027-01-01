# @dsh-external/dsh-forge-context

DSH 的 **agent-authored 上下文压缩插件**（v2），为 Forge 预设提供 T1 / T2 上下文整理、
跨阶段账本、live fold 与压缩面板服务。它与
[`@dsh-external/dsh-project-forge`](https://github.com/Lutra23/dsh-project-forge)
配套使用。

- 当前版本：`2.0.0`
- 适用宿主：DSH Desktop（内核 `0.3.x` 验证；peer 范围 `>=0.2.0-rc.2 <0.4.0-0`）
- 运行环境：Node.js >= 20
- 许可：MIT（见 [LICENSE](LICENSE)）

## 它做什么

- **T1（阶段闭合）**：在 todo 完成 / 阶段推进边界对闭合区段做尾切整理，保留任务与证据，
  释放上下文。
- **T2（跨阶段）**：把多个阶段的事实归并成可继承的账本摘要，保留未决事项并支持回填。
- **Live fold**：在空闲维护窗口按预算自动折叠可整理区域；是否触发由水位与配置决定。
- **面板服务**：为施工图面板提供 `context.status` / `context.candidates` /
  `context.blocks` / `context.search` 等只读查询与手动整理入口。
- **安全护栏**：当前进行中的 turn、受保护的用户原文、工具配对边界与未消费的草稿不会被
  静默折叠；写入走宿主官方 compaction 事务路径。

## 和 forge 的关系

`@dsh-external/dsh-project-forge` 的 `preset.patch.yml` 与
`context-presets.patch.yml` 会把对应 preset 的 `compaction-basic` 行替换为本包
`@dsh-external/dsh-forge-context`，并关闭原生 `tool-result-pruner`。因此：

- 安装 forge 时，本包需要作为依赖一起装进 DSH profile；
- 它**不放**在 `dsh.profile.bundles` 中，而是被 preset 行按包名引用；
- 包名必须保持为 `@dsh-external/dsh-forge-context`。

模型侧 `forge_context` 工具由 forge 宿主插件注册并调用本包导出的共享面板服务；
本包自身不直接注册工具。

## 安装

与 `dsh-project-forge` 一起安装。完整步骤见
[dsh-project-forge/INSTALL.md](https://github.com/Lutra23/dsh-project-forge/blob/main/INSTALL.md)。

简要步骤：

1. 下载 Release 的 `dsh-external-dsh-forge-context-2.0.0.tgz`（或从源码 `npm pack`）。
2. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 增加：

   ```json
   "@dsh-external/dsh-forge-context": "file:<绝对路径>/dsh-external-dsh-forge-context-2.0.0.tgz"
   ```

3. 在同一 profile 安装 `dsh-project-forge` 并把它加入 `dsh.profile.bundles`。
4. 在 profile 目录执行 `pnpm install`，重启 DSH。

单独使用本包时，需要在自定义 preset 中把 `compaction-basic` 行的 `name` 从
`@deepseek-ai/dsh-compaction-basic` 改为 `@dsh-external/dsh-forge-context`，并保留
`@deepseek-ai/dsh-command-compact` 行。

## 构建与测试

```bash
npm ci
npm run build     # esbuild -> dist/index.mjs + dist/engine.mjs
npm test          # 隔离测试（不含依赖真实 DSH Electron 的 host 套件）
```

严格门禁需要本机安装的 DSH Desktop：

```bash
ELECTRON_RUN_AS_NODE=1 STRICT=1 \\
  DSH_TEST_NODE='<DSH_INSTALL_DIR>/DSH.exe' \\
  DSH_KERNEL_ROOT='<DSH_INSTALL_DIR>/resources/app.asar' \\
  npm test
```

Windows PowerShell 写法：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
$env:STRICT = '1'
$env:DSH_TEST_NODE = '<DSH_INSTALL_DIR>/DSH.exe'
$env:DSH_KERNEL_ROOT = '<DSH_INSTALL_DIR>/resources/app.asar'
npm test
```

## 配置

live fold 等运行参数可通过 `~/.dsh/forge-context-livefold.config.json` 覆盖；默认值见
`live-options.ts`。未配置时使用内置安全默认值。压缩模型由宿主 `llm` 服务解析，不写死
任何外部服务地址。

## 目录结构

```text
plugin.mjs            包入口：导出 ForgeCompactionEngine 与 dist/index.mjs
dist/                 构建产物（随包分发；repo 中也提交以便直接安装）
index.ts              面板服务、live fold 挂载、共享会话状态
kernel/               准入、原生区域写入、幂等与持久化回执
history/              原文索引、读取、搜索
state/                保护范围、任务阶段与运行时快照
*.ts                  阶段划分、候选、合成、压缩体会话与诊断
*.test.mjs            隔离测试与真实宿主 host 套件
run-tests.mjs         测试调度器
```

## 许可

MIT，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
