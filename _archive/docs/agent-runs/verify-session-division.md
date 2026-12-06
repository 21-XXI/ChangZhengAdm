# 职责划分：surfaceEntries vs deriveMessages

依据 n1 产物：`test/symbols.md`（上游清单）、`test/surface.md`、`test/derive.md`、`test/cache.md`、`test/explain.md`，并本轮复核源码 `src/core/session.ts`（共 177 行）。
落点说明：若写入 `verify/` 被沙箱拒绝，内容改写至 `test/session-division.md`（n1 与既有多份笔记同一原因，允许范围仅 `src/**`、`test/**`、`package.json`、`tsconfig.json`）。

---

## 0. 一句话分工

- **`surfaceEntries` = 唯一的投影实现**：把事件日志（`eventList` + 每条事件的 `surfaceOp`）投影成**带位置**的可见面 `{seq, message}[]`，含全部过滤规则、重排规则与分页/区间概念。
- **`deriveMessages` = 退化视图 + 记忆化**：**消费** `surfaceEntries()` 的输出，只做一件事 —— `map(e => e.message)` 丢掉 `seq`，包一层 `messageCache`。**不新增任何规则，也不触碰原始条目结构。**

## 1. 对照表（任务要求的维度）

| 维度 | `surfaceEntries()` — `session.ts:107-156` | `deriveMessages()` — `session.ts:158-163` |
| --- | --- | --- |
| **输入** | 无参数。隐式输入两项实例状态：`eventList`（`:24` 声明，`append()` `:75` 唯一写入）与 `entryCache`（`:29`）。两趟遍历 eventList：`:110-116` 收集 hidden、`:121-151` 投影 | 无参数。隐式输入**仅** `messageCache`（`:28`，读 `:159`）。命中即返回；未命中才调 `this.surfaceEntries()`（`:160`）—— **不直接读 `eventList`** |
| **输出类型** | `Array<{ seq: number; message: ChatMessage }>`，按 `seq` 升序（`:153` sort）。**返回缓存本体**（`:155`，无拷贝） | `ChatMessage[]`，顺序/内容/过滤规则完全继承上游。返回 `messageCache` 本体（`:162`，无拷贝；仅外层数组由 `map` 新建） |
| **是否纯函数** | **语义上是纯函数**：结果只由 `eventList` 内容决定，`entryCache` 只是记忆化，不改变语义（`surface.md` §1.1）。实现上**不是**纯函数 —— 内部写 `this.entryCache`（`:154`），且返回共享引用可变 | **语义上是**上游的纯函数（`≡ surfaceEntries().map(e => e.message)`），实现上同样写 `this.messageCache`（`:160`）并返回共享可变引用。**无第二套规则**（`derive.md:9-10`） |
| **是否读缓存** | 读 `entryCache`（`:108`，判非 null 即短路） | 读 `messageCache`（`:159`，判非 null 即短路）；未命中时**穿透**读 `entryCache`（经 `surfaceEntries` `:108`）。注意 `[]` 为真值 → **空结果也被缓存**（`cache.md:119`） |
| **副作用** | 唯一的写：`this.entryCache = slots.map(...)`（`:154`）。**不写事件日志、不落盘、不通知订阅者** | 唯一的写：`this.messageCache = ...`（`:160`）。**不写事件日志、不落盘、不通知订阅者**；但**间接副作用**：首次调用会触发 `surfaceEntries` 的缓存填充 |
| **是否过滤** | **是，全部过滤都在这里**：`replace` 区间进 hidden 被屏蔽（`:110-116`、`:127`）；空 assistant（无 content 且无 toolCalls）丢弃（`:137`）；`turn/start`/`step/*`/`tool/call` 等由 `default: break` 忽略（`:148-149`）；`tool/result` 的 `isError`/meta 不进可见面（`:141-147`） | **否，零过滤**：只是 `map` 取字段，不丢条目、不判空、不改 role |
| **是否排序** | **是**：`slots.sort((a,b) => a.key - b.key)`（`:153`），key 即 seq；compaction 摘要用 `op.startSeq` 作 key（`:123-126`），因此插入到被替换区间起点 | **否**：顺序原样继承 |
| **是否分页** | **不分页**，但负责**区间语义**：`replace` 的 `[startSeq, endSeq]` 闭区间是压缩划区间的基础，压缩侧从 `entries[i].seq` 取 `fromSeq/toSeq`（`compact.ts:154-155`） | **不分页、无 seq**：拿不到位置信息，压缩/前端必须**绕过它**直接调 `surfaceEntries`（`derive.md:56`） |
| **是否触碰原始条目结构** | **是，它就是"条目结构"的定义者**：逐事件类型构造 message（`:129-147`），`assistant/message` 直接复用事件里的 `data.message` 对象引用（`:136-138`），并为每条挂上 `seq` | **否**：只读 `entry.message`，不增删字段、不克隆 `message` 对象（`entryCache[i].message === messageCache[i]`），`seq` 在此丢弃 |

## 2. 派生规则归属（全部在 surfaceEntries，deriveMessages 无份）

| 规则 | 行号 | 归属 |
| --- | --- | --- |
| 收集被 replace 覆盖的 seq → `hidden` | `:110-116` | surfaceEntries |
| compaction 事件 → 一条 `role:'user'` 摘要，占 `op.startSeq` 位 | `:123-126` | surfaceEntries |
| hidden 内事件跳过 | `:127` | surfaceEntries |
| `user/message` → `{role:'user', content}` | `:129-131` | surfaceEntries |
| `system/message` → `{role:'system', content}` | `:132-134` | surfaceEntries |
| `assistant/message` → 原对象，空则丢弃 | `:135-140` | surfaceEntries |
| `tool/result` → `{role:'tool', toolCallId, content}` | `:141-147` | surfaceEntries |
| 其它类型忽略 | `:148-149` | surfaceEntries |
| 按 seq 排序 | `:153` | surfaceEntries |
| `map` 丢 `seq` + 记忆化 | `:160` | deriveMessages（**唯一**职责） |

## 3. 消费方分工（事实）

| 消费方 | 位置 | 用的方法 | 原因 |
| --- | --- | --- | --- |
| 每步发模型请求 | `loop.ts:90` | `deriveMessages` | 只要消息，不要位置 |
| 压缩后重取 | `loop.ts:108`（`:105 if (result.compacted)`） | `deriveMessages` | 压缩已 `append` → 缓存失效 |
| `/tokens` 压力估算 | `main.ts:704`（`:705 pressure`） | `deriveMessages` | 只算 token |
| 提取编排产物 | `execute.ts:95`（`:267`/`:308`） | `deriveMessages` | 倒序找 assistant 文本，无需位置 |
| 压缩规划 | `compact.ts:160`（`:161 planCompaction`，`:154-155` 用 seq） | `surfaceEntries` | **必须用 seq** 划 fromSeq/toSeq |
| SSE `history` 下发前端 | `server.ts:542`（`{seq, ...e.message}`） | `surfaceEntries` | **前端要 seq**；全仓唯一浅拷贝点（`toolCalls` 仍共享） |

即：`surfaceEntries` → 内部派生（`session.ts:160`）+ 需要位置的两处；`deriveMessages` → 需要内容的四处。

## 4. 耦合与约束（下游必须知道）

1. **单向依赖边只有一条**：`eventList → entryCache →(session.ts:160) messageCache`（`cache.md:47`）。`deriveMessages` 是 `surfaceEntries` 的退化视图，无旁路。
2. **失效必须一起**：`append()` 在 `:77`/`:78` 原子置 null。若只置 `:78`，`deriveMessages` 命中 `messageCache` 时不会调 `surfaceEntries`，`entryCache` 空而不重算 → `compact.ts:160`、`server.ts:542` 拿到旧数组（`cache.md:52`）。
3. **共享引用**：两者都返回缓存本体（`:155`、`:162`），`entryCache[i].message` 与 `messageCache[i]` 是同一对象；现有 4 个 `deriveMessages` 调用方均只读（`derive.md:59`）。
4. **空数组被缓存**：`:108`/`:159` 判 `!== null`（写法 `if (...)` 对 `[]` 为真），空历史不会每次重算（`cache.md:119`）。

## 5. 注释与实现差异（事实记录）

- `session.ts:4` 说"消息每次由 deriveMessages() 从事件日志投影出来"：严格说投影发生在 `surfaceEntries`，`deriveMessages` 只取字段 + 记忆化（`derive.md:108`）。
- `session.ts:104` 说"tool/call 不单独成消息"：行为正确，机制是 `:148-149` 的 `default: break` 兜底，无显式 `case 'tool/call'`。

---

## 确认的事实（≤200 字）

`src/core/session.ts:107-156` 的 `surfaceEntries()` 无参，读 `eventList`(:24) 与 `entryCache`(:29)，是**唯一投影实现**：做全部过滤（replace 屏蔽 :110-116/:127、空 assistant :137、其它类型 :148-149）、按 seq 排序(:153)、定义条目结构并附 seq，不含分页，输出 `{seq,message}[]` 并返回缓存本体(:155)。`deriveMessages()`(:158-163) 无参、只读 `messageCache`(:28)，未命中才调 `surfaceEntries()`(:160) 并 `map(e=>e.message)` —— 唯一职责是**丢 seq + 记忆化**，**零过滤、零排序、不改条目结构**，返回本体(:162)。两者语义纯函数但实现有缓存写副作用(:154/:160)，均不落盘、不写事件；`append()` :77/:78 原子失效（`cache.md:47/52`）。调用方：`deriveMessages` 见 `loop.ts:90/108`、`main.ts:704`、`execute.ts:95`；`surfaceEntries` 见 `compact.ts:160`、`server.ts:542`。
