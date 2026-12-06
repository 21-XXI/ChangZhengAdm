# 缓存键 / 写入 / 失效点：surfaceEntries 与 deriveMessages 的派生缓存图

> 采集范围：`src/**`、`test/**`。grep 词：`cache|Cache|invalidate|fingerprint|memo|dirty|stale|revision`。
> **本文件因沙箱限制写入了 `test/cache.md`（`verify/**` 不在写范围内，与 n1 的 `test/symbols.md` 同一原因），请手动移入 `verify/cache.md`。**
>
> 结论先行：**本仓库不存在显式缓存键（无 fingerprint / revision / hash 机制）**。
> 会话侧缓存的唯一「键」是**隐式的「事件日志版本」**，用置 null 式失效实现：`append()` 中把两个字段置 `null`，无版本号、无计数器、无比较。

---

## 1. 会话投影缓存（唯一的派生缓存对）

### 1.1 字段与读写点（`src/core/session.ts`）

| 缓存 | 声明 | 读（命中） | 写（回填） | 返回 | 失效 |
|---|---|---|---|---|---|
| `entryCache: Array<{seq, message}> \| null` | :29 | :108 `if (this.entryCache) return this.entryCache;` | :154 唯一写点 | :155 返回本体（无拷贝） | :78 |
| `messageCache: ChatMessage[] \| null` | :28 | :159 `if (!this.messageCache) {` | :160 唯一写点 | :162 返回本体（无拷贝） | :77 |

- 失效点唯一，且在 `append()` 内**相邻两行原子置 null**：`:77 messageCache`、`:78 entryCache`。
- `appendCompaction`（:169-175）内部调用 `append`，故压缩必然触发 :77/:78 失效。
- 缓存**没有 TTL、没有容量上限、没有 LRU**；生命周期 = `Session` 实例生命周期。
- 缓存**没有键**：两个方法均无参，命中条件是「非 null」，隐含「同一个 `this`」。
- `Session.create`/`open`（:41-56）只构造 `eventList`，两字段保持 `null` → resume 后首次投影必全量重算（无持久化缓存）。

### 1.2 派生关系

```
Session.eventList (:24, private, 唯一真相)
        │  变更唯一入口：append() :67-81
        │      :75 eventList.push(event)
        │      :77 messageCache = null   ← 失效（下游）
        │      :78 entryCache   = null   ← 失效（上游），与 :77 同一同步段
        ▼
surfaceEntries()  :107-156
        键 = 无（隐式 = eventList 版本）
        读 :108  entryCache 命中即短路
        写 :154  entryCache = slots.map(...)   （slots 按 seq 升序 :153）
        返回 :155 本体
        ▼  :160 .map(e => e.message)   ← 唯一依赖边，丢弃 seq
deriveMessages()  :158-163
        读 :159  messageCache
        写 :160  messageCache
        返回 :162 本体
```

依赖方向单向：`eventList → entryCache → messageCache`。`deriveMessages` 是 `surfaceEntries` 的退化视图（只丢 `seq`），无第二套投影规则、无旁路。

### 1.3 为什么必须「一起」失效（语义约束）

- 值上 `messageCache` 是 `entryCache` 的函数（:160）。
- 若只置 :78 不置 :77：`deriveMessages` 命中 `messageCache` 时**不会调** `surfaceEntries`，`entryCache` 被清空却不重算 —— 下次直接调 `surfaceEntries()` 的 `compact.ts:160`、`server.ts:542` 会拿到**旧数组**，造成「模型上下文是新的、压缩规划/前端历史是旧的」分裂。
- 故 :77/:78 必须成对，当前相邻写法是唯一可接受形式。

---

## 2. 消费方（只读）

### 2.1 `surfaceEntries()` 全部调用点（3 处）

| 位置 | 代码 | 用途 | 是否持有缓存引用 |
|---|---|---|---|
| `src/core/session.ts:160` | `this.surfaceEntries().map(e => e.message)` | `messageCache` 唯一数据源 | 立即 map 出新数组 |
| `src/core/compact.ts:160` | `const entries = deps.session.surfaceEntries();` | :161 `planCompaction`；:154-155 用 `entries[i].seq` 出 `fromSeq/toSeq`；:166 `slice(0,boundary)` 作 head | 持有本体并**跨 `await`**（:168 `summarize`）存活 |
| `src/web/server.ts:542` | `runtime.session.surfaceEntries().map(e => ({ seq: e.seq, ...e.message }))` | SSE `history` | 立即浅拷贝，**唯一防御性拷贝点** |

### 2.2 `deriveMessages()` 全部调用点（4 处）

| 位置 | 用途 | 备注 |
|---|---|---|
| `src/core/loop.ts:90` | 每步模型上下文，传 :119-124 `llm.stream` | 位于 :86 `append('step/start')` 之后 → **每步必重算** |
| `src/core/loop.ts:108` | :105 `if (result.compacted)` 分支内、:106 `meter.reset()` 后重取 | 压缩已 append → 必重算 |
| `src/cli/main.ts:704` | `/tokens` → :705 `meter.pressure` | 交互时机，通常命中 |
| `src/orchestrator/execute.ts:95` | `extractArtifact`（:94-104）倒序取最后一条非空 assistant 文本 | 节点收尾，通常命中 |

四处均只读，未发现就地 `push/splice/sort`。

### 2.3 间接派生：`TokenMeter.baseline`（`src/core/tokens.ts`）

这是**第二处缓存**，隐式键 = 消息条数，且依赖 `deriveMessages` 结果的 `length`：

| 项 | 位置 | 内容 |
|---|---|---|
| 字段 | `tokens.ts:57` | `baseline: { tokens; messageCount } \| null` |
| 写入 | `tokens.ts:61-64` `recordUsage(...)`；调用点 `loop.ts:143` `recordUsage(chunk.input, chunk.output, messages.length)` | 键 = 当时的 `deriveMessages().length` |
| 有效期 | `tokens.ts:72` `if (this.baseline && messages.length >= this.baseline.messageCount)` | 条数只增不减则复用，:73-76 只对 `slice(messageCount)` 的新增尾部增量估算 |
| 失效 | `tokens.ts:67-69` `reset()`；调用点 `loop.ts:106`、`cli/main.ts:691` | 两者均在压缩成功后 |
| 依据 | `tokens.ts:66` 注释「压缩后可见面变了，基线作废」 | :72 的条数判据无法自动感知「内容变、条数不变」 |

- 正确性前提：`deriveMessages()` 只在尾部追加、不重排、不改写前缀；该性质由 `surfaceEntries` 投影规则保证（按 `seq` 升序 :153；`compaction` 占 `op.startSeq` :123-126）。
- 漏调 `reset()` 会得到错误压力估算；当前两处成功压缩路径均已调用。

---

## 3. 全仓其它缓存点（与两个投影**无关**，列全以免误判）

| 位置 | 缓存 | 键 / 失效 | 派生自会话投影？ |
|---|---|---|---|
| `src/sandbox/manager.ts:43` | `cached: SandboxStatus \| null` | :51 读、:60/:65 写；**无失效路径** | 否 |
| `src/core/tools/registry.ts:39` | `tools = new Map<string, ToolDef>()` | 键 = 工具名 | 否 |
| `src/core/tools/registry.ts:60-66` | `schemas()` **不缓存**，每次新建数组 | — | 否（每 step 调，:91） |
| `src/mcp/client.ts:26` | `pending = new Map<number, Pending>()` | 键 = JSON-RPC id | 否 |
| `src/tools/todo.ts:15` | `board = new Map<string, TodoItem[]>()` | 键 = 会话/看板 id | 否 |
| `src/core/agent.ts:21/:23` | `running` / `lastResult` | 运行态，非缓存 | 否 |
| `src/web/server.ts:98-99` | `runtimes` / `runs` | 键 = `sessionId`；**对象注册表**，但间接使 session 缓存长期存活 | 否 |
| `src/web/server.ts:397/414/534` | `cache-control: no-cache` | HTTP 头 | 否 |
| `src/tools/search.ts:20` | `'.cache'` | 搜索忽略目录名 | 否 |
| `src/core/prompt/context.ts:5` | 注释讨论 LLM prompt cache | 说明「拼进系统提示词 = 前缀缓存全灭」，正确做法是追加历史尾部；`loop.ts:76` 即追加为 `system/message` | 否（仅注释） |

**未发现**：任何 `invalidate`/`fingerprint` 命名函数；任何基于内容哈希或 `seq` 比较的缓存键；任何把投影结果落盘的缓存。`session.ts:111` 的 `hidden` Set、:118 的 `slots` 都是单次计算的局部量。

---

## 4. 暴露的语义边界（事实）

1. **隐式、全量失效**：任何 `append`（含 `turn/start` :70、`step/start` :86、`tool/call` :210 等**不产生可见消息**的事件）都作废两个缓存。`loop.ts:86` 的 `step/start` 使 :90 每步必全量重算（O(events)）。这是正确性优先的取舍。
2. **返回内部本体**：:155、:162 无拷贝；`entryCache[i].message === messageCache[i]`，`assistant/message` 直接复用事件里的 `data.message`（:136-138）。调用方原地修改会同时污染缓存、`messageCache` 与事件日志。唯一防御拷贝在 `server.ts:542`。
3. **压缩跨 `await` 持旧引用**：`compact.ts:160` 取 `entries`，:168 `await summarize(...)` 期间若同 session 被 `append`，`entries` 成为悬浮旧数组，:173 仍按旧 `fromSeq/toSeq` 写 `compaction`。当前调用链串行（`loop.ts:97-104`），未实际触发。
4. **空结果也被缓存**：`surfaceEntries()` 返回 `[]` 时 `entryCache = []`，而 :108/:159 判「非 null」，空数组为真 → 空结果被记住，不每次重算。

---

## 5. 一句话依赖图

```
append(type,data,op)                       ← 唯一变更入口 / 唯一失效入口
  ├─ eventList.push                        (真相)
  ├─ messageCache = null   :77  ┐ 原子成对
  └─ entryCache   = null   :78  ┘
────────────────────────────────────────
surfaceEntries()  :107  [无键, 命中 :108] ── 写 :154, 返回本体 :155
  ├─ compact.ts:160     压缩规划（用 seq, 跨 await）
  └─ server.ts:542      SSE history（浅拷贝）
       │ :160 .map(e => e.message)   ← 唯一边
       ▼
deriveMessages()  :158  [无键, 命中 :159] ── 写 :160, 返回本体 :162
  ├─ loop.ts:90 / :108   模型上下文（每步必重算）
  ├─ main.ts:704         /tokens 压力估算
  └─ execute.ts:95       extractArtifact
       │ messages.length
       ▼
TokenMeter.baseline  tokens.ts:57  [隐式键 = messageCount, 判定 :72]
                     写 :61-64 / 读 :72-76 / 显式失效 :67-69 ← loop.ts:106, main.ts:691
```
