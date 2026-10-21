# CC03 — 原文搜索与可靠分页

对应设计书 §7.2 与 A11–A13。交付物：`src/history/`，五个模块；证据：`probe-cc03-corpus`（语料）
与 `probe-cc03-history`（行为）。

---

## 0. 一句话

原文恢复的全部要点在于：**索引建在追加日志上，不建在当前可见面上**。这两者只在压缩发生时
分离，而那正是本包唯一有价值的时刻。

---

## 1. 唯一要紧的决定

`buildBlockIndex(session)` 读 `session.snapshotEvents()`，不读 `session.surface.nodes`。

实测（§4.3）：三个真实压缩会话里，被最后一次摘要遮蔽的块分别有 324 / 87 / 364 个，
**全部同时满足"在日志里"与"不在可见面上"**。按 surface 建索引会在用户最可能要原文的时刻
把原文静默丢掉，且失败形态是"没有这个块"而不是"这块被压缩了"。

由此派生：

| 决定 | 理由 |
|---|---|
| `onSurface` 是上报属性，不是过滤条件 | 隐藏的块照样能读出来 |
| `shadowedBy` 取自宿主发布的 `shadowedSeqs` | 不猜"哪条摘要看起来盖住了它" |
| 块 id 用 `b:<seq>` | 挂在宿主自带的稠密序号上；合成计数器会在重建时重编号、作废调用方手里的游标 |
| 只有干净的 `compaction/end`（无 `error`）才算遮蔽成立 | 真实日志里存在带 `error` 的 `compaction/end`，认它就等于宣称原文被替换了、而可见面其实没动 |

**多层摘要**（实测，非推演）：后一次压缩**不**遮蔽前一条 `compaction/summary`，而是遮蔽前一个
替换用的 `user/message`——`summary@466` 盖 `[9..458]`，`summary@1550` 盖 `[467..1541]`。
所以沿 `shadowedSeqs` 向下必然止于真实原文，没有 summary→summary 的边需要防。

---

## 2. 实测语料（`probe-cc03-corpus`）

扫描 `~/.dsh/sessions` 全部会话目录，124 个会话 / 38,746 事件：

| 项 | 值 |
|---|---|
| 可解码 | 84 |
| 不可解码 | 40（37 无版本号 v3 遗留、2 `.v3.`、1 个见 §5.1） |
| 文本块 | text 10,633 · reasoning 4,564 · tool-call 6,968 |
| 结构块 | tool-addition 54 · tool-removal 52 |
| **附件块** | **image 38** |
| 含压缩的会话 | 17 |
| 最长文本块 | **53,757 字符**（超过 4000 的有 2,487 块） |
| 宿主不认识的顶层事件类型 | `forge/task-boundary` |

最后一行见 §6。

---

## 3. 附件：形状与可解析性

**块形状**（38 例实测）：

```json
{ "type": "image",
  "attachment": { "attachmentId": "sha256:999e3161…", "mediaType": "image/png",
                  "width": 1680, "height": 945, "bytes": 127782, "name": "01_form_filled.png" } }
```

**落盘位置**：`~/.dsh/attachments/v1/objects/<前2位hex>/<全64位hex>`，47 个对象、38 个分片。

**引用自带完整性证明**——抽样实测文件名等于内容哈希（`064ead90…` 两个方向一致，385303 字节）。
所以模块能如实回答"字节还在不在"，而不是暗示它还在：

- `sha256:999e3161…` → `verified`，127,782 字节，重算哈希与地址一致
- 全零地址 → `missing`，理由 `blob not present in the store`
- `sha256:../../../windows/win.ini` → 拒绝（`attachmentPath` 返回 `null`）
- `sha256:abc` → 拒绝

严格到只认 64 位小写十六进制是**安全要求**而非洁癖：`attachmentId` 来自持久会话数据，要拼成
文件路径，模式宽松一点就是从任意日志可达的路径穿越。

**两处结构性拒绝**（设计书 §7.2）：没有任何函数返回关于图片的文字（不描述、不摘要、不 OCR），
也没有任何地方写图片。提示里那句 `the screenshot shows a filled-in form` 是**消息本身的正文**，
不是从图里提取的——探针以 `textOnlyIsProse: true` 断言了这一点。

---

## 4. 行为实测（`probe-cc03-history`）

### 4.1 A11 — 明确请求必须返回正文

| 检查 | 结果 |
|---|---|
| 同一块读两次 | 两次字节相同（2902 / 2902） |
| 读工具结果全文 | 与原文一致，头尾标记都在（2842 字符，1 页） |
| **再读一次** | 仍与原文一致（`againEqualsOriginal: true`） |
| 不存在的 blockId | 显式 `invalid` + `nextAction`，不返回像空块一样的空串 |

A11 在实现里表现为**一处"没有"**：`read.ts` 里没有任何读缓存，不是关掉的、也不是藏在开关后面。
"你读过了"这种优化要加进来，必须先删掉那段注释——这是故意留的代价。

### 4.2 A12 — 不共享可见性 + 新鲜度

| 检查 | 结果 |
|---|---|
| A 会话搜 B 的标记 | 0 命中；B 搜自己的标记 1 命中 |
| **两会话同一个路径** | 各自只看到自己的文本（0 / 1） |
| 缓存状态 | `rebuilt` → `cached` → 按会话失效后仍是 `cached` |
| 日志推进后的新鲜度 | 推进前 0 命中 → 推进后 1 命中，缓存报 `rebuilt` |
| 历史标记 | 每一项 `historical === true`，`recordedAt` 与宿主写入事件的时间一致 |

缓存按**日志版本**失效而不是按时间：TTL 会在压缩后继续供一段时间的旧语料，而那恰恰是语料含义
刚刚改变的时刻。跨会话搜索在 API 面上不存在——`searchSession` 只收一个 `BlockIndex`。

### 4.3 A13 — 长文本、中文、附件、多层摘要

| 检查 | 结果 |
|---|---|
| 100KB 单条（**合成**） | 逐字节往返成功；26 页；102,400 字符 |
| 每页字符预算 | 最大页 4,860 ≤ 5,200；正文 2,400–4,000；**0 页超限** |
| 每页 token 预算 | 最大 1,008 ≤ 1,200（**宿主自己的估计器**）；0 页超限 |
| 中文 11,705 字符 | 往返一致，3 页，孤立代理项 0 |
| 全代理对 18,003 字符 | 往返一致，5 页，孤立代理项 0 |
| 原始切分对照 | `slice(0,3)` 切出 **1** 个孤立代理项；`sliceSafe` 切出 **0** |

最后一行是判别力的来源：同一个位置，朴素切片会产出无效文本，吸附后不会。只报"0 个孤立代理项"
而没有那个 1 作对照，证明不了吸附起了作用。

`rawSliceMidPair: 1` 也说明这不是假想问题——`str.slice` 按 UTF-16 码元切，起止边界各需要一个
吸附函数（`snapEnd` 后退、`snapStart` 前进），用错边要么重复一个字要么丢一个字。

**真实压缩会话**（经官方编解码还原，非自造事件）：

| 会话 | 摘要数 | 被最后一次摘要遮蔽的块 | 全部不在可见面上 | 恢复往返 |
|---|---|---|---|---|
| `session-170feeae…` | 3 | 324 | ✓ | ✓ |
| `session-344a9a01…` | 3 | 87 | ✓ | ✓ |
| `session-80b18c15…` | 2 | 364 | ✓ | ✓ |

被恢复的块一律 `onSurface: false` 且 `inSurface: false`，同时 `inLog: true`，并且能被搜索命中
（`hitsIncludeBlock: true`）。

---

## 5. 本轮抓到并修掉的缺陷

### 5.1 日志文件名选反了，把整个语料颠倒过来

`findSessionLogs` 原本硬编码 `session.jsonl.zstd`。实测：本机 42 个该名文件**全是 v3 遗留内容**
（官方解码器报 `expected format v4 physical header`），而 85 个当前日志叫
`session.v4.jsonl.zstd`。

照原样索引会**把全部旧日志当语料、把全部现役会话漏掉**——而且文件都在、都能解压，失败形态是
"没有这个块"而不是"读错了文件"，属于最难查的一类。改为按版本号取最高，无版本号视为最低，
并把同目录所有代次一并上报。修正后 42 → 124 个会话、0 → 84 个可解码。

### 5.2 `readAll` 会读过头

表现：100KB 合成块完美往返（它是最后一块），而中文块往返失败、真实日志里被压缩的工具结果往返
失败——因为它们后面还有块。这正是"不漏字不越界"里**越界**的那一半：一页读完后游标指向下一块，
跟着走就会静默追加无关文本。修法是收在目标块的边界上。

这个缺陷是靠真实数据暴露的：只用一块的夹具会全绿。

### 5.3 `KNOWN_SESSION_EVENT_TYPES` 是 `Set` 不是数组

`seam.d.ts` 里声明成 `readonly string[]`，于是 `.includes()` 类型检查通过、运行期炸。
本文件开头那句"tsc 无法证明宿主同意"就是这个意思——这次是靠运行而非类型发现的。已按实测改正。

### 5.4 `new Session(...)` 的第四个参数不是继承事件数

实测签名是 `constructor(id, seed, header, mode = 'snapshot', inheritedEventCount, projections)`。
最自然的写法 `new Session(id, seed, header, inheritedEventCount)` 会把数字塞进 `mode`，然后被拒，
报的还是 `seeded session requires an inherited event count`——一个把人引向错误参数的措辞。

官方入口是静态方法 `Session.create(id, seed, header, inheritedEventCount)` /
`Session.fromRestore(...)`。本机 84 个可解码会话里 **11 个是播种会话**（带 `parentSession` 的
派生会话），用错入口会整类漏掉，而漏掉的表现是"还原失败"。已补进 `seam.d.ts`。

### 5.5 我自己的三处断言打偏（不是模块缺陷，但会污染证据）

诚实记下来，因为它们的共同特征是**报出一个看起来像模块缺陷的 false**：

1. 探针写死 `b:4`/`b:5` 读块，而序号取决于夹具追加了几条事件 → "读工具结果"那格实际读的是不存在
   的位置，报回 0 字符。改成按 `kind` 找块。
2. 中文夹具用 `chars > 1000` 过滤后的第一个，而不是我口头认定的那一块。改成按内容特征定位。
3. 拿**整页**去和**单块**比相等。`readPage` 是"从这里开始读一页"，本来就会跨块读到预算用完，
   于是 60 字符的块因为那一页含着 2842 字符的工具结果而报 false。改成验"页首项就是被请求的那一
   块"与"页确实向后续块延伸"——后者反而是 `readPage`（跨块）与 `readAll`（单块）语义分工的现场
   证据。

第 3 条尤其值得记：**一个断言写错方向，会把正确行为报成缺陷**，而不修就会去改本来对的代码。

---

## 6. 未覆盖与已知限制

- **100KB 单条是合成夹具**。本机真实最长文本块 53,757 字符，所以报告里标 `synthetic: true`。
  把它说成真实恢复就是伪造证据。
- **40/124 个会话不可解码**，索引对它们没有入口。这不是 CC03 的缺陷：37 个是 v4 之前遗留的
  无版本号文件，2 个是 `.v3.`，官方提供了 `releasedV3SessionFormatCodec` 但 CC03 的运行期路径
  根本不经磁盘（见下条），所以未接。**离线审计工具**要用 v3 编解码器补上这一块。
- **运行期不经磁盘**。插件拿到的是宿主已经解好码的 `Session`；`scripts/lib/session-log.cjs`
  服务于探针与离线审计，不在插件的运行路径上。设计书 §7.2 说"按会话与日志版本缓存"，
  实现取的是"日志版本"这一半（`LogVersion` 变化即失效）。
- **token 估计器由调用方注入**。`read.ts` 不 import 宿主 meter，缺省走 `approxTokens` 并在页头
  声明 `tokenSource: 'approx'`。接到宿主估计器是 CC04 工具层的事；探针已用宿主估计器验过。
- **`forge/task-boundary` 判读**：本机有 1 个 v4 日志因它被官方恢复路径整体拒绝。**这不是现行
  forge 的缺陷**——`dsh-project-forge/lib/task-events.js` 已经改为把它装在 `todo/write` 的
  `data.forgeEvent` 里，并提供了 `scripts/repair-task-event-flags.cjs`；受影响的是该修复之前的
  遗留日志。判读依据在对方仓库的 `test/desktop-task-format.cjs`：它显式断言旧顶层形式会抛
  `unknown event type`、而补 `ignorable: true` 后能恢复。**未验证**宿主重启时是否走同一校验集。
- **未做**：跨会话搜索（设计书明确首版不开放）、后向分页、摘要的父子树形展示。

---

## 7. 证据索引

| 产物 | 内容 |
|---|---|
| `scripts/out/probe-cc03-corpus.json` | 124 会话语料：块类型、键签名、压缩事件、文本长度分布、日志代次 |
| `scripts/out/probe-cc03-history.json` | A11–A13 全部断言 + 三个真实压缩会话的恢复结果 |
| `scripts/lib/session-log.cjs` | 共享日志读取（zstd 逐帧 + 官方编解码 + 代次选择） |
| `src/history/text.ts` | 文本提取、代理对安全切片、附件引用形状 |
| `src/history/blocks.ts` | 块索引、`LogVersion`、`shadowedBy`、多层摘要走法 |
| `src/history/read.ts` | 三重预算分页、页头游标、`historical` 标记 |
| `src/history/search.ts` | 会话内搜索、按日志版本失效的语料缓存 |
| `src/history/attachments.ts` | 内容寻址解析与校验、路径穿越防护 |

复现：`node scripts/run-probe.mjs cc03-corpus` / `cc03-history`。
`tsc -p tsconfig.json` exit 0；`npm run build` 产出 `dist/index.js` 61.2 KB。
