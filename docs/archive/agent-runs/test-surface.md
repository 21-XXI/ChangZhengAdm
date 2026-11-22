# surfaceEntries 逐项核查：输入、产物、生效层、触发路径

依据：n1 的 test/symbols.md（行号已复核一致）+ 本轮逐点读源码。
涉及文件：src/core/session.ts、src/core/events.ts、src/core/compact.ts、src/core/loop.ts、src/cli/main.ts、src/web/server.ts、src/orchestrator/execute.ts。
落点说明：任务要求的 verify/surface.md 被沙箱拒绝（允许范围仅 src/**、test/**、package.json、tsconfig.json），故内容落到 test/surface.md，与 test/symbols.md 同一原因。需要时请两者一起移入 verify/。

---

## 0. 结论速览

| 项 | surfaceEntries | deriveMessages |
| --- | --- | --- |
| 定义 | src/core/session.ts:107-156 | src/core/session.ts:158-163 |
| 输入 | 无参数；只读 this.eventList（:111、:121） | 无参数；只调 this.surfaceEntries()（:160） |
| 产物 | Array<{ seq, message }>，按 seq 升序，返回缓存本体 :155 | ChatMessage[]，返回缓存本体 :162 |
| 生效层 | 数据/投影层（事件日志 → 可见面），唯一投影实现 | 同为数据/投影层，是 surfaceEntries 的退化视图（丢 seq） |
| 缓存 | entryCache（:29 声明 / :108 读 / :154 写 / :155 返回） | messageCache（:28 声明 / :159 读 / :160 写 / :162 返回） |
| 失效 | append() :78 置 null | append() :77 置 null（相邻，原子失效） |
| 调用点 | 3 处：session.ts:160、compact.ts:160、server.ts:542 | 4 处：loop.ts:90、loop.ts:108、main.ts:704、execute.ts:95 |

---

## 1. surfaceEntries（src/core/session.ts:107-156）

### 1.1 输入
- 形参：无。签名为 surfaceEntries(): Array<{ seq: number; message: ChatMessage }>。
- 隐式输入仅两项实例状态：
  - this.eventList（:24 声明，唯一写入点是 append() :75）—— 两趟遍历都读它（:111 收集 hidden，:121 投影）。
  - this.entryCache（:29）—— 命中即短路（:108）。
- 因此可视为 eventList 的纯函数投影：缓存不改变语义，append 之外的任何状态都不影响结果。

### 1.2 产物结构与投影规则（两趟）

ChatMessage 定义在 src/core/events.ts:22-27：{ role: 'system'|'user'|'assistant'|'tool'; content: string; toolCalls?: ToolCallBlock[]; toolCallId?: string }

| 阶段 | 行号 | 行为 |
| --- | --- | --- |
| 第一趟：收集屏蔽区间 | :110-116 | 对每个 surfaceOp 为 replace 的事件，把闭区间 [startSeq, endSeq] 全部 seq 加入 hidden |
| 第二趟：逐事件投影 | :121-151 | 见下 |
| compaction 事件 | :123-126 | push(op.startSeq, { role:'user', content: event.data.summary }) 后 continue —— 摘要占被替换区间起点位置，先于 :127 判断故不受 hidden 影响 |
| 被盖住的事件 | :127 | hidden.has(event.seq) → 跳过 |
| user/message | :129-131 | { role:'user', content: data.content } |
| system/message | :132-134 | { role:'system', content: data.content } |
| assistant/message | :135-140 | 取 data.message 原对象引用；:137 若 content 为空且无 toolCalls 则丢弃（空 assistant 跳过） |
| tool/result | :141-147 | { role:'tool', toolCallId: data.callId, content: data.content }；isError / meta 不进可见面 |
| 其它类型 | :148-149 | default: break —— turn/start、step/start、step/end、tool/call、turn/end 全部忽略 |
| 排序 | :153 | slots.sort((a,b) => a.key - b.key)，按 key（= seq）升序 |
| 缓存写入 | :154 | this.entryCache = slots.map(...)，seq 来自 slot.key |

注释与实现差异：:104 注释写 tool/call 不单独成消息，实现上没有显式的 case 'tool/call'，靠 :148-149 的 default 落空。行为一致，机制与表述不同。

### 1.3 生效层
- 数据/投影层，不进视图层。它是事件日志 → 模型可见消息的唯一投影实现；deriveMessages 只是它的 map 退化，不构成第二套规则。
- 缓存不可变假设：entryCache 一旦算出，在下次 append 前对所有人是同一个数组对象（:155 返回本体，无拷贝）；调用方原地修改会污染全部消费者和 messageCache（两者共享 message 对象引用）。

### 1.4 触发路径（全仓 3 个调用点）

路径 A —— 每步向模型发请求（最热）
  loop.ts:90  messages = session.deriveMessages() → session.ts:160 → surfaceEntries()
  同步链，deriveMessages 首算时必然触发。

路径 B —— 自动压缩
  loop.ts:94-96  meter.pressure >= thresholdRatio 且 compaction.enabled
  → loop.ts:97  compactSession()
  → compact.ts:160  entries = deps.session.surfaceEntries()   （直接调用）
  → compact.ts:161  planCompaction(entries, retainRatio ?? 0.16)
  → compact.ts:166-168  renderTranscript(head) + summarize(llm)
  → compact.ts:173  session.appendCompaction(summary, fromSeq, toSeq) → append() 失效缓存
  → compact.ts:174  session.flush()
  → loop.ts:108  messages = session.deriveMessages()   （压缩后重取，重建缓存）
  fromSeq/toSeq 取自 entries[...].seq（compact.ts:154-155），这正是 surfaceEntries 必须返回 seq 的原因：planCompaction 用 seq 而非下标划区间。

路径 C —— 手工压缩（CLI /compact）
  main.ts:678  text === '/compact'
  → main.ts:682  compactSession({...}) → compact.ts:160 surfaceEntries()

路径 D —— Web/SSE 历史事件（视图层）
  GET /api/sessions/:id/stream   server.ts:208-212
  → server.ts:211 this.stream(...)
  → server.ts:539-543 sse(res,'history',{ messages: runtime.session.surfaceEntries().map(e => ({ seq: e.seq, ...e.message })) })
  由浏览器 src/web/client.html:177 的 addEventListener('history', ...) 消费。唯一做浅拷贝的调用点，防序列化时改动缓存本体（但 toolCalls 数组仍是共享引用）。

路径 E —— 编排节点会话
  execute.ts:95 在 extractArtifact() 内调用 deriveMessages()，触发点：
  - execute.ts:267：节点 agent.waitIdle() + assertTurnSucceeded 成功后，取最后一条非空 assistant 文本作为 record.artifact；
  - execute.ts:308：record.artifact ?? extractArtifact(session) 兜底再取一次。
  同文件的 sumUsage()（execute.ts:79-92）走 session.events，不经过 surface 投影。

非触发路径（明确不会调用）：flush()(:84-88)、subscribe()(:90-95)、get events(:58)、get lastSeq(:62)、构造器(:31-39)、Session.create/open(:41-56) 都不读写 surface 缓存；但 create/open 造出的新实例缓存天然为 null，首次访问必然重新投影（支撑回放一致类测试）。

---

## 2. deriveMessages（src/core/session.ts:158-163）

### 2.1 输入
无形参；唯一数据源 this.surfaceEntries()（:160），另读 this.messageCache（:159）。

### 2.2 产物结构
- ChatMessage[]（events.ts:22-27），顺序、内容、空消息过滤规则完全继承 surfaceEntries，只丢掉 seq。
- 返回 this.messageCache 本体（:162），无拷贝。message 元素与 entryCache 中是同一引用；只有最外层数组是新的（map 产生）。
- 空历史边界：surfaceEntries() 返回 [] 时 messageCache = []，而 :159 的 if (!this.messageCache) 对数组对象判真，故空历史会缓存为空数组、不会每次重算。

### 2.3 生效层
同为数据/投影层，不新增规则；用途是只要模型消息、不要位置的便利视图。消费方横跨三层：引擎层（loop.ts 发请求）、CLI 视图层（main.ts /tokens 估算）、编排层（execute.ts 提取产物），拿到的都是同一份数组本体。

### 2.4 触发路径（4 个调用点）

| 路径 | 位置 | 上游触发 | 用途 |
| --- | --- | --- | --- |
| 每步取上下文 | loop.ts:90 | runTurn() 的 step 循环（:84） | 传给 llm.stream({ messages })（:119-124） |
| 压缩后重取 | loop.ts:108 | :105 if (result.compacted) | 用新可见面发本次请求 |
| /tokens 命令 | main.ts:704 | CLI 读入 '/tokens'（:703） | meter.pressure(...)（:705）估算上下文压力 |
| 提取节点产物 | execute.ts:95 | execute.ts:267 / :308 | 倒序找首条非空 assistant 文本，截断 3000 字 |

loop.ts:143 的 deps.meter?.recordUsage(..., messages.length) 使用同一数组长度，属消费方，不额外触发投影。

---

## 3. 两条路径的关系与一致性

- deriveMessages() 等价于 surfaceEntries().map(e => e.message)（:160 逐字如此）。不存在两套投影规则，模型看到的与压缩/SSE 看到的 seq 结构永远同源。
- 失效原子性：append() 在 :77-78 相邻两行同时置 null；appendCompaction（:169-175）内部走 append，故压缩必然失效。messageCache 是 entryCache 的下游派生，即使中途只置一个，重新计算的顺序（:160 先取新 surfaceEntries）也保证一致。
- 副作用：compact.ts:173 的 appendCompaction 会同步置空缓存并通知 subscribers（:79），因此 loop.ts:108 的重取是必须的，否则会用压缩前的数组。

---

## 4. 事实性注意事项（供下游判断风险）

1. 返回内部引用：surfaceEntries :155 与 deriveMessages :162 都返回缓存本体；entryCache[i].message 与 messageCache[i] 是同一对象（assistant/message 更是直接复用事件里的 data.message，:136-138）。调用方原地修改会污染会话视图。
2. 浅拷贝不彻底：server.ts:542 的 { seq, ...entry.message } 只摊平一层，toolCalls 数组引用仍共享。
3. 排序稳定性依赖：:153 的比较函数使顺序依赖 sort 稳定性。compaction 摘要 key = op.startSeq；该事件本身仍在 eventList 中但被 hidden 跳过（:127），故不与摘要同 key 冲突。若未来出现同 key 来源需重新评估顺序。
4. replace 区间可重叠：:110-116 对多条 replace 各自展开，无合并校验；嵌套/重叠压缩时 hidden 取并集正确，但会按各自 startSeq 插入多条摘要消息。
5. 注释与实现差异：:104 说 tool/call 不单独成消息，机制是 :148-149 default: break。
6. tool/result 丢弃 isError：可见面里 tool 消息只有 toolCallId + content，错误标记靠 content 文本表达。

---

## 确认的事实（≤200 字）

src/core/session.ts:107-156 的 surfaceEntries() 无参，只读 eventList(:24) 与 entryCache(:29)，产出按 seq 升序的 {seq,message}[]，返回缓存本体(:155)；规则：compaction 投影成 user 摘要占 op.startSeq(:123-126)，replace 区间被 hidden 屏蔽(:110-116,:127)，tool/call 等由 default 忽略(:148-149)。deriveMessages(:158-163) 即 surfaceEntries().map(e=>e.message)，返回本体(:162)。两者均在数据投影层，append() :77/:78 原子失效。触发：loop.ts:90/108、main.ts:704、execute.ts:95(:267/:308)、compact.ts:160（loop.ts:97 自动、main.ts:682 手动）、server.ts:542（GET /api/sessions/:id/stream，唯一浅拷贝）。
