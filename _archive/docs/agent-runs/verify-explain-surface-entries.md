# surfaceEntries 与 deriveMessages 的分工与缓存因果

对象：`src/core/session.ts` 中的两个实例方法（`Session` 类内，均无参数）。
前置事实：session 里**没有**"消息列表"这个可变状态，消息每次由事件日志投影而来（session.ts:4 的模块注释即此设计意图）。

---

## 1. surfaceEntries 的职责与输出形态

**职责**：把只追加的事件日志投影成"模型此刻可见的消息序列"，并且**为每条消息一并交出来源 seq**。它解决的是"哪些事件还在可见面上、它们按什么顺序出现"。

**输出形态**：`Array<{ seq: number; message: ChatMessage }>`（session.ts:107）。注意 seq 是**位置键**，不是消息属性；它是压缩时划区间的依据——session.ts:99 的注释明说"投影必须把位置一并交出来，不能只给消息数组"。

**投影规则**（session.ts:110-155）：
1. 第一遍收集所有 `surfaceOp` 为 `{op:'replace', startSeq, endSeq}` 的事件，把区间内每个 seq 放进 `hidden` 集合（:110-116）。
2. 第二遍按 `event.type` 投影到 `slots`（:121-151）：
   - 带 replace 的事件（即 `compaction`）投影成**一条摘要消息** `{role:'user', content: data.summary}`，位置取 `op.startSeq`，并 `continue`（:123-126）——所以它自身不被 hidden 过滤，而是占据被替换区间的起点。
   - `user/message` → user（:129-131）；`system/message` → system（:132-134）。
   - `assistant/message` → **整体透传** `data.message`（含 toolCalls），但内容为空且无 toolCalls 时跳过（:135-140，判断在 :137）。
   - `tool/result` → `{role:'tool', toolCallId: data.callId, content}`（:141-147）。
   - `tool/call` 及其他类型不单独成消息（:148-149）；tool 调用信息由 assistant 消息自带（:104 注释）。
   - `hidden.has(event.seq)` 的事件在 switch 之前就被跳过（:127）——即便它本身是合法消息类型。
3. 按 `key` 升序排序（:153），再映射为 `{seq, message}` 写入 `entryCache`（:154）。

**关键性质**：输出是**纯投影结果**，对同一 `eventList` 是确定性的；日志只追加不改写，所以"可见面"完全由 `surfaceOp` 决定。

---

## 2. deriveMessages 的职责，以及为何必须消费 surfaceEntries 的结果

**职责**：产出直接喂给模型 API 的 `ChatMessage[]`（session.ts:158-163）。实现是先查 `messageCache`，未命中则 `this.surfaceEntries().map(e => e.message)`（:160）。

**为什么必须走 surfaceEntries，而不能自己遍历 `eventList`**：

1. **可见面规则集中在一处**。若 deriveMessages 自行遍历，就必须复制四类投影规则（:129-147）、压缩替换区间语义（:110-116, :123-126）、空 assistant 过滤（:137）、排序（:153）。两份实现一旦漂移，模型看到的上下文和压缩算出的区间就不是同一个世界。
2. **压缩后必须立即反映**。`compactSession` 先按 `surfaceEntries()` 的 `entries[i].seq` 算出 `fromSeq/toSeq`（compact.ts:160-161、:154-155），再 `appendCompaction`（compact.ts:173 → session.ts:169-174，底层就是 `append` 一条 `surfaceOp:{op:'replace'}` 事件）。deriveMessages 只要走 surfaceEntries，就会自动吃到 `hidden` 集合与摘要占位消息；否则摘要不会被插入，被替换的原文也不会消失，模型会看到"摘要 + 原文并存"。
3. **顺序与配对**。assistant 的 toolCalls 与其后的 `tool/result` 靠 seq 排序保证相邻（:153），跳过 `tool/call`（:148-149）也避免了重复。绕开 surfaceEntries 就要重建这套排序与配对。
4. **分工复用的现实证据**：同一份 surfaceEntries 结果被三处消费——压缩规划（compact.ts:160-161）、SSE 历史（server.ts:542）、deriveMessages（session.ts:160）。三者看到的是同一份可见面。

**边界**：deriveMessages 只做"剥掉 seq"（:160 的 `.map`），不做任何语义处理；它把结构信息（seq）让给需要的人，自己只对模型负责。

---

## 3. 分工边界

| 维度 | surfaceEntries（:107-156） | deriveMessages（:158-163） |
| --- | --- | --- |
| 角色 | **采集/投影**：从日志算出可见面与位置 | **转换/适配**：把可见面降维成模型输入 |
| 输入 | `eventList` + 各事件的 `surfaceOp` | surfaceEntries 的结果 |
| 输出 | `{seq, message}[]`（保结构、保位置） | `ChatMessage[]`（丢掉 seq） |
| 消费方 | compact.ts:160、server.ts:542、session.ts:160 | loop.ts:90、loop.ts:108、execute.ts:95、main.ts:702 |
| 缓存 | `entryCache`（:29 声明，:108 读，:154 写） | `messageCache`（:28 声明，:159 读，:160 写） |

一句话：**surfaceEntries 负责"有哪些消息、各自来自哪个 seq"，deriveMessages 负责"按这个顺序发给模型"**。deriveMessages 是 surfaceEntries 的**下游消费者**，不是并列的第二条采集路径。

---

## 4. 缓存必须同时失效的因果

唯一失效点：`append()` 在 session.ts:77-78 把 `this.messageCache = null; this.entryCache = null;` 一起置空。任何写日志的路径最终都走这里——包括 `appendCompaction`（:169-174，内部调用 `append`）。只读操作（`flush` :84、`subscribe` :90、`events` getter :58）不失效，因为它们不改变 `eventList`。

### 4.1 若只失效 messageCache、不失效 entryCache

`deriveMessages` 会 `this.surfaceEntries()`（:160）拿回**旧的** entryCache（:108 提前返回），再 map 成消息——于是 `messageCache` 虽然重算了，但重算的原料是陈旧的。

**错误现象**：
- 新 append 的 user/assistant/tool 消息**完全不进模型上下文**：模型每步都在回答"上一轮之前的对话"，表现为重复回答、忘记刚说过的内容、tool 结果永远看不到（loop.ts:90 拿到的 messages 缺当前步新增的事件）。
- 压缩更明显：`appendCompaction`（session.ts:169-174）追加的 `compaction` 事件不会反映到 entryCache，`hidden` 集合也不重算（:110-116）——**摘要消息不出现，被替换的原文继续留在上下文里**。上下文不但没缩短，反而因为摘要缺失而"压了却没用"，压力检测会反复触发压缩（loop.ts:94-110）。
- `compactSession` 自己直接调 surfaceEntries（compact.ts:160），看到的是旧可见面，会基于旧 seq 区间**重复压缩同一段**（plan.fromSeq/toSeq 来自 compact.ts:154-155），产生连续 compaction 事件；而模型侧因缓存陈旧看不到任何变化，形成"压缩空转"。
- SSE 历史（server.ts:542）同样陈旧，前端刷新后看到的历史缺最新消息，与后端实际状态不一致。
- 由于 entryCache 是从不更新的"第一批快照"，错误会**持续累积且不可恢复**，除非重启进程重新 `Session.open`（session.ts:53-56 用日志重建实例）。

### 4.2 若只失效 entryCache、不失效 messageCache

`surfaceEntries` 会正确重算，但 `deriveMessages` 在 :159 看到 `messageCache` 非空就直接返回 `this.messageCache`（:162），**根本不调用 surfaceEntries**，:160 那行的重算永远不会发生。

**错误现象**：
- 与 4.1 表现类似（模型上下文停在旧快照、压缩对模型不可见），但**可见面在别处是对的**：`compactSession`（compact.ts:160）和 SSE 历史（server.ts:542）拿到的是新鲜的 entryCache。于是出现**内部矛盾**：压缩按新 seq 算出区间并 `appendCompaction` 成功，Web 端历史也显示了摘要，唯独**模型自己看不到摘要**。这种"界面正确、模型失忆"的不一致比 4.1 更难排查。
- 由于 messageCache 同样是一次性快照，错误同样不可自愈。
- 附带的更隐蔽场景：`messageCache` 是从旧 entryCache map 出来的数组（:160），而 entryCache 已被替换为新数组——两个缓存**指向不同的可见面快照**，此后任何按消息内容做的逻辑（如 execute.ts:95 拼文本、main.ts:702 输出）都与压缩规划口径不同。

### 4.3 结论

`messageCache` 的成立前提是"它是 entryCache 的函数"（:160 是唯一写点）。因此 **entryCache 一变，messageCache 必然作废**；二者是同一条派生链上的两级缓存，必须原子失效（:77-78 放在同一个方法里、紧邻赋值，正是为此）。若只失效一个，不是"少刷新一次"，而是两个消费者看到**不一致的可见面**，且因缓存无版本号、无回退机制而永久偏离。

**补充风险（非本次改动引入）**：两个缓存返回的都是内部同一数组引用（:155、:162）；调用方原地修改会污染缓存。`server.ts:542` 用 `({seq: entry.seq, ...entry.message})` 浅拷贝规避了，但 deriveMessages 的调用方（loop.ts:90/108、execute.ts:95、main.ts:702）拿到的是 `messageCache` 本体——若有调用方 mutate 数组元素，后续读到的就是被改过的内容，且不会触发任何失效。

---

## 确认的事实（≤200 字）

- `src/core/session.ts:107` surfaceEntries 返回 `{seq, message}[]`；hidden 集合 :110-116，压缩投影为 user 摘要占位 :123-126，hidden 过滤 :127，空 assistant 跳过 :137，tool/call 不单列 :148，排序 :153，写 entryCache :154。
- `:158-163` deriveMessages = `surfaceEntries().map(e=>e.message)`（:160），读 messageCache :159。
- 缓存声明 :28-29；唯一失效点 `append` :77-78 同时置 null；`appendCompaction` :169-174 走 append。
- 消费方：compact.ts:160（planCompaction :117 依赖 seq）、server.ts:542（浅拷贝）、session.ts:160；deriveMessages 调用点 loop.ts:90/108、execute.ts:95、main.ts:702。
- 只失效 entryCache 时 deriveMessages 在 :159 命中缓存、跳过 surfaceEntries（:160），出现"压缩生效但模型失忆"；只失效 messageCache 则模型与 SSE/压缩看到不同快照。缓存返回内部同一引用（:155、:162），无写保护。
