# 安装说明（dsh-forge-context）

本包与 [`dsh-project-forge`](https://github.com/Lutra23/dsh-project-forge) 配套使用。
完整安装（含 forge 的 bundle 注册、二进制路径与验证）请看：
<https://github.com/Lutra23/dsh-project-forge/blob/main/INSTALL.md>。

## 前置条件

- DSH Desktop，内核 `0.3.x`（peer 范围 `>=0.2.0-rc.2 <0.4.0-0`）
- Node.js >= 20
- pnpm（用于修改 DSH profile 依赖）

## 1. 获取安装包

### A. Release

从 [`dsh-forge-context` Releases](https://github.com/Lutra23/dsh-forge-context/releases)
下载 `dsh-external-dsh-forge-context-2.0.0.tgz`。

### B. 从源码构建

```bash
git clone https://github.com/Lutra23/dsh-forge-context.git
cd dsh-forge-context
npm ci
npm run build
npm pack      # -> dsh-external-dsh-forge-context-2.0.0.tgz
```

`npm pack` 只包含 `dist/`、`plugin.mjs`、许可证与说明文档；源码与测试保留在仓库中。

## 2. 安装到 DSH profile

1. 在 `~/.dsh/profiles/desktop/package.json` 的 `dependencies` 中加入：

```json
"@dsh-external/dsh-forge-context": "file:<绝对路径>/dsh-external-dsh-forge-context-2.0.0.tgz"
```

2. 确认 `dsh.profile.bundles` 中**没有** `@dsh-external/dsh-forge-context`
   （它由 forge 的 preset patch 按包名引用）。
3. 安装 `dsh-project-forge` 并把它加入 `dsh.profile.bundles`，见 forge 的 INSTALL。
4. 在 profile 目录执行 `pnpm install`，然后重启 DSH。

> ⚠ 包名必须为 `@dsh-external/dsh-forge-context`。forge 的 patch 文件与运行时动态
> 导入都按这个包名解析。

## 3. 验证

- 重启后选择 **forge** 预设（或使用已替换 compaction 行的内置预设）；
- 在会话中调用 `forge_context` 查看状态 / 候选 / 回执；或通过 `forge_panel` 的上下文
  面板查看整理状态；
- 若面板或工具报 `FORGE_CONTEXT_UNAVAILABLE`，检查本包是否在 profile 依赖中、包名是否
  正确、`pnpm install` 是否完成。

## 4. 单独替换自定义 preset

如果不安装 forge，只想在自己的 preset 中使用本压缩插件，把对应 preset 的：

```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
```

改为：

```yaml
- id: compaction-basic
  name: '@dsh-external/dsh-forge-context'
```

保留 `command-compact` 行；如同时存在 `tool-result-pruner`，按需禁用以免与本插件重复
裁剪。

## 5. 卸载

从 profile `package.json` 的 `dependencies` 删除 `@dsh-external/dsh-forge-context`，
在 profile 目录执行 `pnpm install`，重启 DSH。

## 6. 排障

| 症状 | 处理 |
| --- | --- |
| `FORGE_CONTEXT_UNAVAILABLE` | 包名/依赖/安装三者之一不对；确认安装的是 2.0.0 |
| 压缩未触发 | 检查当前 preset 是否真的引用了本包，以及上下文水位 / 配置阈值 |
| 严格测试在 `host.test.mjs` 失败 | 需要真实 DSH 安装并设置 `DSH_TEST_NODE` / `DSH_KERNEL_ROOT` |
| 升级后行为仍是旧版 | 重启 DSH；确认 `pnpm-lock` 指向新 tgz |
