# CC07 实测结论：内嵌面板上下文标签

2026-10-08 · 对应工作包 CC07（taskId=184）。探针：`scripts/probe-cc07-panel.cjs`（4/4 步，`scripts/out/probe-cc07-panel.json`）。
tsc 零错、tsup 成功。回归：插件 cc01 24/24、cc04 88/88、cc05 11/11、cc06 12/12；引擎侧 native-panel+task-policy+reliability+bridge 26/26。

## 交付面

| 文件 | 内容 |
|---|---|
| `src/panel-service.ts`（dsh-forge-context） | 宿主侧面板数据层：按会话隔离的 PinStore/NO_GAIN/整理请求队列；read/readBlockFull 无模型路径 |
| `lib/context-panel.cjs`（dsh-project-forge） | context.* 分发层：live Map 身份门、动态 import 插件包（失败不缓存）、参数校验 |
| `lib/task-bridge.js` | panel() 一行接入 context.*（宿主内处理，不落 daemon） |
| `lib/runtime-api.cjs` | 独立窗口的 context.* 清晰降级（SESSION_NOT_LIVE，提示用内嵌面板） |
| `ui/index.html` + `ui/panel.js` + `ui/panel.css` | "上下文"标签：会话选择、六卡（压力裁决/阶段保护/候选/原文检索+块列表/整理请求）、窄窗折叠 |

## 通道架构（§3/§7.3 的落地）

```
内嵌面板 → dsh-panel api 路由（CSRF 门）→ taskBridge.panel
  → context-panel.cjs：live.get(sessionId)（宿主进程内活动会话）
    → 动态 import @dsh-external/dsh-forge-context → panel-service.handle(session)
daemon 全程不参与（无 Session）；独立窗口面板 → runtime-api → SESSION_NOT_LIVE 降级。
```

依赖方向干净：dsh-project-forge 不硬依赖插件包——未安装时 FORGE_CONTEXT_UNAVAILABLE 降级，
失败解析不缓存（CC08 装好后下次面板调用即用，无需改码）。

## A25 的机器证据（三层）

**panel-service 层**（dist 直测）：
- 跨会话隔离：A 会话 pin 后其候选区间收缩，B 会话候选不受影响；
- 看原文不偷偷请求模型：readFull/readPage 的 JSON 载荷无 provider/model/llm/summar 字段（结构保证）；
- 整理请求队列：未送达可取消（true）、送达后取消被拒（false）、跨会话不泄漏；
- 未接线压力：unavailable + verdict=observe。

**context-panel 层**（真分发器 + mock live）：
- 包不存在 → FORGE_CONTEXT_UNAVAILABLE（降级而非半载）；
- 幽灵会话（live 无此 id）→ SESSION_NOT_LIVE——断线/跨会话身份门；
- 活会话：status 真数据、pin 落地（pinned 数组含该 seq）、空 query → INVALID_REQUEST。

**路由层**（真 installDshPanel + bridge mock）：
- 无 CSRF 的 context.* POST → 403（旧缓存不可写——沿用既有门）；
- 带 CSRF → 透传 bridge，载荷 method/action/sessionId 完整；
- 页面含 data-tab="context"、css 含窄窗断点（720px 折叠单列）、js 含 renderContext。

## 踩坑记录

1. **凭 Outline 记签名必翻车**：panel-service 初稿三处调用（searchSession/readPage/readAll）参数全错——
   Outline 只有名字没有参数表。修正规则：接线前读实现签名。
2. **PinResult.pinned 是 PinEntry[]**：面板想返回 seq 列表时用同名键覆盖会把类型打穿（number[] 冒充
   PinEntry[]）——tsc 拦下。改 `pinnedSeqs` 分离两个语义。
3. **动态渲染的元素挂不上静态监听**：ctx-session 在 renderContext 的 innerHTML 里，静态
   addEventListener 时不存在；用 document 级 change 委托。
4. **fail() 不带 code 等于让调用方解析文案**：参数校验错误统一 INVALID_REQUEST。
5. **mkdirSync(dirname(dir)) 只建到父层**：写包目录要先建包目录本身（recursive: true 建目标）。

## 装载说明（宿主插件侧，重启 App 生效）

task-bridge.js / runtime-api.cjs / ui 三件套属宿主插件侧文件——按 AGENTS.md 铁律**必须重启 App**
（组装期 import 一次，不热重载）。探针直接 require 源码已验证行为。daemon 侧无改动（本轮未动引擎侧文件）。

## 未覆盖 / 移交 CC08

- 插件包真实安装（profile node_modules 的 junction）后 context-panel 的动态 import 才能解析到真包；
  探针用同构 shim 验证了同一条代码路径。
- request-summary 的"送达"（宿主适配在安全点 followup）与面板 pending 列表的联动展示——探针验证了
  队列语义，真实送达接线属 CC08。
- 压力计量的宿主数据源（tokenMeter → PressureSource）未接：面板如实显示"未接线"。
- 窄窗布局的目视验收（真人开面板看）留给 CC08 上线核对；探针只证 css 断点存在。
