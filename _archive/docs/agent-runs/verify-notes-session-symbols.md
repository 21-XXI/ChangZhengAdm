# session.ts 符号核查：surfaceEntries / deriveMessages 定义与全部调用点

> 核查方式：直接读源码（不引用工作区已有 .md 结论）。文件 `src/core/session.ts` 共 177 行。

## 1. 定义行号与签名

| 符号 | 行号 | 签名 | 可见性 |
|---|---|---|---|
| `surfaceEntries` | `src/core/session.ts:107-156` | `surfaceEntries(): Array<{ seq: number; message: ChatMessage }>` | 类的公开方法（无 `private`），无形参 |
| `deriveMessages` | `src/core/session.ts:158-163` | `deriveMessages(): ChatMessage[]` | 类的公开方法，无形参 |

两者都不是模块级导出函数，是 `export class Session`（`:19`）的实例方法。

相关状态字段：
- `:28` `private messageCache: ChatMessage[] | null = null;`
- `:29` `private entryCache: Array<{ seq: number; message: ChatMessage }> | null = null;`
- 失效点 `:77-78`（`append()` 内相邻两行同时置 `null`）

派生关系（事实）：`deriveMessages()` 唯一数据来源是 `this.surfaceEntries()`（`:160` 逐字 `this.messageCache = this.surfaceEntries().map((entry) => entry.message)`）；`surfaceEntries()` 不调用 `deriveMessages()`。依赖方向单向：`eventList → entryCache → messageCache`。

职责（读实现得出）：
- `surfaceEntries` 是唯一投影实现：`:110-116` 用 `surfaceOp.op === 'replace'` 的区间构造 `hidden` 集合；`:121-151` 遍历 `eventList`，`replace` 事件投影成一条 `{role:'user', content: event.data.summary}` 占 `op.startSeq`（`:123-126`），被 cover 的 seq 跳过（`:127`），`user/message`、`system/message`、`assistant/message`（空内容且无 toolCalls 则跳过，`:137`）、`tool/result` 各成一条；`:153` 按 key 升序排序；`:154` 写入 `entryCache` 并 `:155` 返回缓存本体。
- `deriveMessages` 只是去 `seq` 的记忆化视图，无独立规则。

---

## 2. `surfaceEntries()` 全部调用点（源码 3 处）

| # | 位置 | 传入参数 | 返回值用法 | 触发者 / 上下文 |
|---|---|---|---|---|
| 1 | `src/core/session.ts:160` | 无 | `.map(e => e.message)` 写入 `messageCache` | **内部**：`deriveMessages()` 首次计算时触发（缓存未命中 `:159`） |
| 2 | `src/core/compact.ts:160` | 无 | `const entries = ...` 持有本体；`:161` 传 `planCompaction(entries, retainRatio ?? 0.16)`；`:154-155` 用 `entries[i].seq` 产出 `fromSeq/toSeq`；`:166` `entries.slice(0, plan.boundary)` 作 head 渲染 transcript；`:168` `await summarize(...)` 后 `:173` appendCompaction | **压缩规划**。触发链：`compactSession()` 被 `src/core/loop.ts:97`（主循环自动压缩，压力超阈值）与 `src/cli/main.ts` 手动 `/compact`（`:682` 附近）调用。注意跨 `await` 持有返回值 |
| 3 | `src/web/server.ts:542` | 无 | `.map(e => ({ seq: e.seq, ...entry.message }))` 作为 SSE `history` 事件的 `messages` 字段下发 | **事件推送 / 面板渲染**：`private stream(sessionId, req, res)`（`:528`）在 SSE 连接建立时（`:539 sse(res,'history',...)`）推送。这是唯一做防御性浅拷贝的调用点 |

（`src/bench/run.ts:152` 只是提示词字符串里提到 `surfaceEntries`，非调用。）

---

## 3. `deriveMessages()` 全部调用点（源码 4 处）

| # | 位置 | 传入参数 | 返回值用法 | 触发者 / 上下文 |
|---|---|---|---|---|
| 1 | `src/core/loop.ts:90` | 无 | `let messages: ChatMessage[] = ...`，随后 `:95` 传给 `meter.pressure`，`:119-124` 传给 `llm.stream({ model, messages, tools: schemas, signal })` | **Agent 主循环**：每步开头（`:86` append `step/start`、`:88` flush 之后）取模型上下文。只读 |
| 2 | `src/core/loop.ts:108` | 无 | `messages = session.deriveMessages();` 重新赋值 | **Agent 主循环 / 压缩后重取**：位于 `:105 if (result.compacted)` 分支内、`:106 meter.reset()` 之后，用于本步请求。只读 |
| 3 | `src/cli/main.ts:715` | 无 | `const messages = ...` → `:716 meter.pressure(messages, registry.schemas(), options.compaction.contextWindow)` | **CLI `/tokens` 命令**（`:714 if (text === '/tokens')`）：仅做 token 压力估算，只读 |
| 4 | `src/orchestrator/execute.ts:95` | 无 | `const messages = ...` → `:96-102` 尾部倒序找最后一条非空 `assistant` 文本，超 `maxChars=3000` 截断 | **产物提取** `extractArtifact(session, maxChars = 3000)`（`:94`）：只遍历 `length`/`[i]`，`slice` 作用于字符串，不回写数组 |

结论：4 个调用点全部**无参数、只读**，未发现 `push/splice/sort` 等原地修改。

## 4. `deriveMessages()` 测试调用点（5 个文件 / 11 处）

| 位置 | 上下文 |
|---|---|
| `test/session.test.ts:39` | 「deriveMessages 从事件日志投影出模型历史」：断言 `messages.map(m => m.role)` 与长度 4 |
| `test/session.test.ts:58` | 「重开会话后投影结果完全一致（回放）」：存 `before` |
| `test/session.test.ts:60` | 同上：`reopened.deriveMessages()` 与 `before` `deepEqual` |
| `test/session.test.ts:81` | 「压缩用 replace 盖住区间」：断言内容为 `['sys','摘要：…','最近一句话']` |
| `test/session.test.ts:88` | 同上：`Session.open(...).deriveMessages().length` |
| `test/compact.test.ts:110` | `const before = session.deriveMessages().length;`（压缩前基线） |
| `test/compact.test.ts:120` | `const after = session.deriveMessages();` |
| `test/compact.test.ts:133` | `assert.deepEqual(reopened.deriveMessages(), after)` |
| `test/loop.test.ts:100` | 断言角色序列 `['system','user','assistant','tool','assistant']` 及 toolCalls/content |
| `test/loop.test.ts:115` | 重新打开会话后 `deepEqual` 对比 `messages` |
| `test/loop.test.ts:244` | 压缩后断言 `surface[0].role==='system'`、`surface[1].content` 匹配 `/^摘要：/` |
| `test/orchestrator.test.ts:170` | `reopened.deriveMessages().length >= 2` |
| `test/repair.test.ts:53` | `reopened.deriveMessages()`，断言末条为 `tool` 且 `toolCallId === 'call_1'` |
| `test/repair.test.ts:61` | `deepEqual(Session.open(...).deriveMessages(), messages)` |

测试中**没有**直接调用 `session.surfaceEntries()`；surfaceEntries 在测试里只经由 deriveMessages 与 compactSession 间接覆盖。

## 5. 可复核的边界事实

- 缓存命中判据是 `if (this.entryCache)`（`:108`）与 `if (!this.messageCache)`（`:159`），对数组判真假 → 空数组 `[]` 也为真，空结果会被缓存，不重复计算。
- 两者都返回缓存**本体**（`:155`、`:162`），`entryCache[i].message` 与 `messageCache[i]` 是同一对象引用；`assistant/message` 更是直接复用事件里的 `data.message`（`:136-138`）。
- `appendCompaction`（`:169-175`）内部走 `append`，因此必然触发 `:77-78` 双失效。
