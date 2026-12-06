# surfaceEntries 与 deriveMessages：分工，以及缓存为什么必须一起失效

> 落点说明：内容原本要写到 `verify/explain.md`，但沙箱只允许写 `src/**`、`test/**`、
> `package.json`、`tsconfig.json`，故等价写入本文件 `test/explain.md`，请手动移入 `verify/`。

本文只讨论 `src/core/session.ts` 里的数据投影层。核心前提是：**Session 没有"消息列表"这个状态**
（见 `src/core/session.ts:4` 的文件头注释）。消息永远是从 `eventList` 里现算出来的，缓存只是
这份投影的备忘，不是第二份真相。

---

## 一、分工：一个是"带位置的投影"，一个是"纯消息视图"

### 1.1 `surfaceEntries()` —— 投影的唯一实现

位置：`src/core/session.ts:107-156`

| 项 | 内容 |
| --- | --- |
| 输入 | 无参数。只读两个成员：`eventList`（`:24` 声明）与自己的备忘 `entryCache`（`:29`） |
| 输出 | `Array<{ seq: number; message: ChatMessage }>`，按 `seq` 升序（`:153` 排序） |
| 缓存 | 命中即返回（`:108`）；未命中则全量重算，写回 `entryCache`（`:154`） |
| 返回值性质 | **返回缓存数组本体，不做拷贝**（`:155`） |

投影规则（全部集中在这一个方法里）：

1. **收集被替换区间**：遍历 `eventList`，把每个 `surfaceOp.op === 'replace'` 事件的
   `[startSeq, endSeq]` 逐 seq 塞进 `hidden`（`:110-116`）。
2. **压缩事件投影成一条摘要**：遇到 `replace` 事件本身，不为它保留自己的 seq，而是以
   `op.startSeq` 为位置、`event.data.summary` 为内容，造一条 `role: 'user'` 消息
   （判定 `:123`，`push` 在 `:124-125`）—— 摘要"占据被替换区间的起点位置"（规则说明见 `:103`）。
3. **屏蔽被替换区间**：`hidden.has(event.seq)` 的事件跳过（`:127`）。事件本身仍在日志里
   （`:102`：从可见面移除，但不删）。
4. **四类事件投影成消息**（`:129-147`）：`user/message`（`:129-131`）、`system/message`
   （`:132-134`）、`assistant/message`（`:135-140`，空内容且无 `toolCalls` 的跳过，见 `:137`）、
   `tool/result`（`:141-146`）。
5. **其余一律忽略**：`default: break`（`:148-149`）。因此 `tool/call` 不单独成消息 ——
   assistant 消息自带 `toolCalls`（`:104`），`step/start`、`usage` 等控制事件同样不进可见面。
6. **按 key 排序后落缓存**（`:153-154`）。排序之所以必要：摘要用 `startSeq` 做 key，
   它与原事件的 seq 顺序在追加顺序上未必一致，必须重新排。

### 1.2 `deriveMessages()` —— 丢掉位置的纯消息视图

位置：`src/core/session.ts:158-163`

| 项 | 内容 |
| --- | --- |
| 输入 | 无参数。不读 `eventList`，只读 `surfaceEntries()` 的结果与 `messageCache`（`:28`） |
| 输出 | `ChatMessage[]` |
| 缓存 | 命中即返回（`:159`）；未命中写 `messageCache`（`:160`） |
| 返回值性质 | **返回缓存数组本体，不做拷贝**（`:162`） |

它**不引入任何新规则**。`:160` 是唯一需要看的一行：

```ts
this.messageCache = this.surfaceEntries().map((entry) => entry.message);
```

即 `deriveMessages() ≡ surfaceEntries().map(e => e.message)`，`seq` 在这一步被丢弃。

### 1.3 谁消费谁：单向、有明确理由的两级分层

```
eventList ──(投影规则)──> entryCache ──(丢 seq)──> messageCache
   :24                      :29   :154              :28   :160
       └──────── 全实现在 surfaceEntries() :107-156 ────────┘
```

消费方分工：

| 消费方 | 位置 | 用的是哪个 | 为什么 |
| --- | --- | --- | --- |
| Agent 主循环，每步取消息发请求 | `src/core/loop.ts:90` | `deriveMessages()` | 送 `llm.stream`（`:119-124`）只需消息，`ChatMessage` 不带 seq |
| Agent 主循环，压缩后重取 | `src/core/loop.ts:108` | `deriveMessages()` | 位于 `:105` 的 `result.compacted` 分支内，压缩改变了可见面，必须重取 |
| 压缩规划 | `src/core/compact.ts:160` | `surfaceEntries()` | `planCompaction` 需要 `entries[i].seq` 来定 `fromSeq`/`toSeq`（`:154-155`） |
| `/tokens` 压力估算 | `src/cli/main.ts:704` | `deriveMessages()` | 只算 token，不需要位置 |
| 产物提取 | `src/orchestrator/execute.ts:95` | `deriveMessages()` | `extractArtifact` 从末尾找 assistant 文本（`:96-101`），不需要位置 |
| SSE `history` 下发前端 | `src/web/server.ts:542` | `surfaceEntries()` | 前端要按 seq 定位/增量渲染，故带 seq 浅拷贝 |

要点：

- **`seq` 是分层的唯一动因。** 需要"这条消息来自日志哪个位置"的消费方（压缩规划、前端渲染）
  走 `surfaceEntries()`；只需要内容的走 `deriveMessages()`。若只保留一个方法，要么到处带 seq
  污染 `llm.stream` 的入参，要么压缩无从定位边界。
- **上报链路同源。** `llm.stream`（`loop.ts:119-124`）拿到的消息与前端 SSE `history`
  （`server.ts:542`）来自同一份投影，只是一个丢了 seq、一个是浅拷贝。
- **`sumUsage`（`execute.ts:79-92`）读原始 `events`，不经过这里。** 用量统计与可见面解耦，
  压缩不会让统计丢数。
- **浅拷贝只出现在 `server.ts:542`**（`{ seq: entry.seq, ...entry.message }`）；
  `surfaceEntries`/`deriveMessages` 都直接返回缓存本体，调用方遵守只读约定 —— 4 个
  `deriveMessages` 调用方（`loop.ts:90/108`、`main.ts:704`、`execute.ts:95`）确实都只读。

---

## 二、为什么两类缓存必须一起失效

### 2.1 事实：缓存键是隐式的，失效点是唯一的两行

- 全仓没有 `fingerprint` / 哈希键 / 版本比较 —— 缓存键就是隐含的「`eventList` 版本」。
- `entryCache` 声明 `:29`，读 `:108`，写 `:154`，返回本体 `:155`。
- `messageCache` 声明 `:28`，读 `:159`，写 `:160`，返回本体 `:162`。
- **唯一的失效点**是 `src/core/session.ts:77-78`，紧挨着的两行：

```ts
this.messageCache = null;   // :77
this.entryCache = null;     // :78
```

- `appendCompaction`（`:169-175`）不自己碰缓存，只调用 `append`（`:170`），因此压缩必然
  经由 `:77/:78` 使两级缓存同时失效。

### 2.2 依赖是单向的：`eventList → entryCache → messageCache`

`messageCache` 的**唯一**数据来源就是 `surfaceEntries()`（`:160`，两条缓存之间唯一的依赖边）：

- 只让 `entryCache` 失效 → `messageCache` 仍是旧值 → `deriveMessages()` 在 `:159` 命中旧缓存，
  **根本不会走到 `:160`**，也就不会重算 `entryCache`。
- 只让 `messageCache` 失效 → `deriveMessages()` 在 `:160` 调 `surfaceEntries()`，而后者在 `:108`
  命中旧 `entryCache` → 新 `messageCache` 由**旧条目**生成。

结论：**任何一级活着、另一级失效，都会把旧数据重新"焊"回来**。所以失效必须是原子的一对重置，
`:77` 与 `:78` 之间不能插入任何可能读投影的逻辑。

### 2.3 不一起失效时的错误现象推演

以「压缩」为触发场景（最容易观察，因为压缩会**删除**可见区间并**插入**摘要）。注意
`loop.ts:86` 每步都 `append('step/start')`，所以 `:77/:78` 实际每步都会执行 —— 一旦删掉
其中一行，它**每步都是错的**，不是偶发。

**情形 A：漏掉 `:77`（`messageCache` 不清，`entryCache` 清）**

1. 用户发新消息 → `append('user/message')` 把 `entryCache` 置 null，`messageCache` 仍是旧数组。
2. `loop.ts:86` `append('step/start')`、`:90` 调 `deriveMessages()` → `:159` 命中旧 `messageCache`
   → 返回不含新消息的旧数组。
3. `llm.stream`（`loop.ts:119-124`）收到**上一轮**的对话。模型看不见用户刚说的话，表现为
   "答非所问""重复上一轮回答""像没收到输入"。
4. `:94-95` 的 token 压力估算也用这份旧数组，压缩阈值判断基于过期长度。

症状可辨识度：**整轮对话永续落后一步（off-by-one turn）**，且追不上 —— 每轮都落后一轮。

**情形 B：漏掉 `:78`（`entryCache` 不清，`messageCache` 清）**

1. 压缩发生：`appendCompaction`（`compact.ts:173`）→ `append` 把 `messageCache` 置 null。
2. `loop.ts:108` 重取 `deriveMessages()` → `:160` 调 `surfaceEntries()` → `:108` 命中**压缩前**的
   `entryCache` → 用旧条目重建 `messageCache`。
3. 结果：**压缩看起来"没生效"**。被压掉的区间仍在上下文里，摘要消息不出现，压力估算
   （`loop.ts:95`）依旧超标 → 下一步仍触发压缩 → 反复压缩、反复无效，形成"压缩风暴"，
   token 与延迟同时飙升，而上下文永不缩小。
4. 同一份脏数据还漏到另外三个面：
   - `compact.ts:160` 拿到旧 `entries`，`planCompaction` 基于过期边界重新规划（`:154-155` 的
     `fromSeq`/`toSeq` 指向已失效区间），可能算出重叠的 replace 区间 —— 日志里出现区间重叠的
     `compaction` 事件。
   - `server.ts:542` 的 SSE `history` 把旧数组发给前端 → **刷新页面后历史没变**，UI 上看不到
     任何压缩痕迹；而磁盘日志（已 `flush`，`compact.ts:174`）里摘要事件确实存在。
     **内存视图与日志文件不一致** —— 最难查的一类 bug，重启进程后现象消失。
   - `main.ts:704` 的 `/tokens` 显示压缩前的 token 数。
5. `:155` 返回缓存本体，这个旧数组是**同一对象引用**被反复下发；下游若误写会将旧对象改脏
   并长期存活。

**情形 C：两行都在但顺序颠倒 / 中间插入逻辑** —— 只要 `:77` 之后、`:78` 之前有代码可能读投影，
就会命中 `entryCache` 非 null + `messageCache` null 的半失效状态，`deriveMessages` 基于旧条目
重建缓存，退化成情形 B。所以这两行必须是紧邻的纯赋值。

### 2.4 顺带：`TokenMeter.baseline` 是另一套缓存，别混

`src/core/tokens.ts:57` 的 `baseline` 隐含键是 `messages.length`（判定 `:72`，写入 `:61-64`），
它**不由 `:77/:78` 失效**，而靠显式 `reset()`（`:67-69`）在 `loop.ts:106`（压缩后）与
`main.ts:691`（手动压缩）调用。压缩后若只重置 session 缓存而不 `reset()` meter，基线长度
会按旧消息集累计，压力比长期偏低 —— 同一类"两个缓存不同步"，只是同步责任落在调用方而非 `append`。

---

## 三、一句话总结

`surfaceEntries()` 是唯一的投影实现，负责"**事件日志 → 带 seq 的可见面**"；`deriveMessages()`
只是它去掉 seq 的视图，自身零规则。`messageCache` 完全由 `entryCache` 派生（`:160` 是唯一依赖边），
所以任一级残留旧值都会把过期数据反灌回来 —— 失效必须在 `append` 的 `:77-78` 作为一对原子赋值
完成，且 `appendCompaction` 走 `append`（`:170`）保证了压缩也覆盖在内。
