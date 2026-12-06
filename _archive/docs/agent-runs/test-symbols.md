# 符号清单：surfaceEntries / deriveMessages / 缓存失效

> 采集方式：全仓 grep `surfaceEntries|deriveMessages|messageCache|entryCache`（含 src/**、test/**、verify/**、README.md）。
> 行号基于当前工作区文件内容（src/core/session.ts 共 177 行）。
> 注意：任务要求的落点 `verify/symbols.md` 被沙箱拒绝（允许范围仅 src/**、test/**、package.json、tsconfig.json），故改落 `test/symbols.md`；内容等价，可直接移入 verify/ 使用。

## 1. 定义位置（src/core/session.ts）

### 1.1 surfaceEntries

| 行号 | 代码片段 | 说明 |
| --- | --- | --- |
| :98-106 | `/** 可见面条目：消息 + 它来自哪个 seq。…… */` | doc 注释，四条投影规则 |
| :107 | `surfaceEntries(): Array<{ seq: number; message: ChatMessage }> {` | 定义（全仓唯一） |
| :108 | `if (this.entryCache) return this.entryCache;` | 缓存读 |
| :110-116 | `const hidden = new Set<number>();` … `op.op === 'replace'` → `hidden.add(seq)` | 收集被 replace 盖住的 seq 区间（闭区间） |
| :118-119 | `const slots: Array<{ key: number; message: ChatMessage }> = [];` / `const push = (key, message) => slots.push({ key, message });` | 内部槽位 |
| :121-126 | `if (op && ... op.op === 'replace') { push(op.startSeq, { role: 'user', content: event.data.summary }); continue; }` | compaction 事件投影成一条 user 摘要，占 `startSeq` 位置 |
| :127 | `if (hidden.has(event.seq)) continue;` | 被盖住的事件跳过 |
| :129-131 | `case 'user/message': push(event.seq, { role: 'user', content: event.data.content });` | 用户消息 |
| :132-134 | `case 'system/message': push(event.seq, { role: 'system', content: event.data.content });` | 系统消息 |
| :135-140 | `case 'assistant/message':`；:137 `if (!message.content && !(message.toolCalls && message.toolCalls.length > 0)) break;` | 空 assistant 跳过；toolCalls 随消息自带 |
| :141-147 | `case 'tool/result': push(event.seq, { role: 'tool', toolCallId: event.data.callId, content: event.data.content });` | 工具结果 |
| :148-149 | `default: break;` | `tool/call` 等靠默认分支忽略，不单独成消息 |
| :153 | `slots.sort((a, b) => a.key - b.key);` | 按 seq 排序 |
| :154 | `this.entryCache = slots.map((slot) => ({ seq: slot.key, message: slot.message }));` | 缓存写（唯一写点） |
| :155 | `return this.entryCache;` | 返回内部数组本体（无拷贝） |

### 1.2 deriveMessages

| 行号 | 代码片段 | 说明 |
| --- | --- | --- |
| :158 | `deriveMessages(): ChatMessage[] {` | 定义（全仓唯一） |
| :159 | `if (!this.messageCache) {` | 缓存读 |
| :160 | `this.messageCache = this.surfaceEntries().map((entry) => entry.message);` | 唯一写点，也是类内唯一对 surfaceEntries 的调用 |
| :162 | `return this.messageCache;` | 返回内部数组本体（无拷贝） |

### 1.3 缓存字段与失效

| 行号 | 代码片段 | 说明 |
| --- | --- | --- |
| :28 | `private messageCache: ChatMessage[] \| null = null;` | 字段声明 |
| :29 | `private entryCache: Array<{ seq: number; message: ChatMessage }> \| null = null;` | 字段声明 |
| :67 | `append<T>(type: string, data: T, surfaceOp: SurfaceOp = 'append'): SessionEvent<T> {` | 唯一写入 `eventList` 的入口（:75 `this.eventList.push(event)`） |
| :77 | `this.messageCache = null;` | **失效点** |
| :78 | `this.entryCache = null;` | **失效点** |
| :169-175 | `appendCompaction(summary, fromSeq, toSeq) { this.append('compaction', {...}, { op: 'replace', startSeq: fromSeq, endSeq: toSeq }); }` | 因走 append，故同样触发 :77-78 |

不触发失效的路径（不修改 `eventList`）：
- `flush` :84-88（只清 `pending` 落盘）
- `subscribe` :90-95
- getter `events` :58-60、`lastSeq` :62-64
- 构造器 :31-39（新实例缓存初始为 null）；`Session.create` :41-51、`Session.open` :53-56 都经构造器重建。

## 2. 引用点（排除定义自身）

### 2.1 调用 surfaceEntries 的地方（全仓仅 3 处）

| 文件:行号 | 关键代码 | 用途 |
| --- | --- | --- |
| src/core/session.ts:160 | `this.surfaceEntries().map((entry) => entry.message)` | deriveMessages 的唯一数据源 |
| src/core/compact.ts:160 | `const entries = deps.session.surfaceEntries();` | 压缩规划输入；:161 `planCompaction(entries, deps.retainRatio ?? 0.16)`；:154-155 用 `entries[start].seq` / `entries[start + relBoundary - 1].seq` 产出 `fromSeq`/`toSeq`；:173 `deps.session.appendCompaction(...)`；:174 `flush()` |
| src/web/server.ts:542 | `messages: runtime.session.surfaceEntries().map((entry) => ({ seq: entry.seq, ...entry.message })),` | SSE `history` 事件；**唯一做浅拷贝的调用方** |

### 2.2 调用 deriveMessages 的地方（src）

| 文件:行号 | 关键代码 | 用途 |
| --- | --- | --- |
| src/core/loop.ts:90 | `let messages: ChatMessage[] = session.deriveMessages();` | 每步取模型上下文 |
| src/core/loop.ts:108 | `messages = session.deriveMessages();` | 位于 :105 `if (result.compacted)` 分支内，压缩后重取 |
| src/cli/main.ts:704 | `const messages = session.deriveMessages();` | `/tokens` 命令估算上下文压力（:705 `meter.pressure(...)`） |
| src/orchestrator/execute.ts:95 | `const messages = session.deriveMessages();` | `extractArtifact` 中倒序取最后一条非空 assistant 文本 |

### 2.3 测试引用（test/**）

| 文件:行号 | 关键代码 | 断言要点 |
| --- | --- | --- |
| test/session.test.ts:16 | `test('deriveMessages 从事件日志投影出模型历史', ...)` | 标题引用 |
| test/session.test.ts:39 | `const messages = session.deriveMessages();` | :42 角色序列 `['system','user','assistant','tool']`；:44-45 toolCalls/`toolCallId` 配对；:47 `messages.length === 4` |
| test/session.test.ts:58 | `const before = session.deriveMessages();` | 与 :60 `assert.deepEqual(reopened.deriveMessages(), before)` 成对，验证 open 后回放一致 |
| test/session.test.ts:60 | `assert.deepEqual(reopened.deriveMessages(), before);` | 回放一致 |
| test/session.test.ts:81 | `const messages = session.deriveMessages();` | :84 压缩后内容 `['sys', '摘要：之前在做一件事', '最近一句话']`；:87 事件数 +1 |
| test/session.test.ts:88 | `assert.equal(Session.open(store, session.id).deriveMessages().length, messages.length);` | 回放长度一致 |
| test/compact.test.ts:110 | `const before = session.deriveMessages().length;` | 压缩前长度 |
| test/compact.test.ts:120 | `const after = session.deriveMessages();` | :121 `after.length < before`；:122-124 `after[1]` 为 user 且以 `^摘要：` 开头 |
| test/compact.test.ts:133 | `assert.deepEqual(reopened.deriveMessages(), after);` | 压缩后回放一致 |
| test/loop.test.ts:100 | `const messages = session.deriveMessages();` | 单轮投影断言 |
| test/loop.test.ts:115 | `assert.deepEqual(reopened.deriveMessages(), messages);` | 回放一致 |
| test/loop.test.ts:244 | `const surface = session.deriveMessages();` | :245 `surface[0].role === 'system'`；:246 `surface[1].content` 匹配 `^摘要：`；:247 末条 `'好的。'`（端到端压缩） |
| test/orchestrator.test.ts:170 | `assert.ok(reopened.deriveMessages().length >= 2);` | 节点会话确实落盘 |
| test/repair.test.ts:53 | `const messages = reopened.deriveMessages();` | :54-55 末条为 `tool` 且 `toolCallId === 'call_1'`（修复后配对） |
| test/repair.test.ts:61 | `assert.deepEqual(Session.open(store, session.id).deriveMessages(), messages);` | 修复后回放一致 |

### 2.4 仅出现符号名的字符串/文档（非代码引用）

| 文件:行号 | 内容 |
| --- | --- |
| src/core/session.ts:4 | 文件头注释「消息每次由 deriveMessages() 从事件日志投影出来」 |
| src/bench/run.ts:133 | `{ id: 'explain', brief: '解释 src/core/session.ts 里 surfaceEntries 与 deriveMessages 的分工……' }` |
| README.md:30 | bench 结果表行（`explain` 任务的 token 对比 292,103 → 411,364） |
| verify/explain-surface-entries.md:1,8,23,29,31,33,35-40,46,49,52,54,60,62,64,68-69,71,73,75,78-80,84,86,92-96 | 既有分析文档，引用的行号与本次核对结果一致 |

## 3. 缓存失效的事实

1. **唯一失效点**：`append()` 在 session.ts:77-78 相邻两行把 `messageCache`、`entryCache` 同时置 `null`。全仓再无其它置 null 的位置，也没有版本号、失效回调或监听式失效。
2. **所有改变可见面的写路径都经过 append**：`appendCompaction`（:169-175）内部调用 `append`，因此压缩必然触发 :77-78；`SessionStore.append`（store 层）只落盘，不触碰缓存。
3. **依赖链**：`messageCache` 是 `entryCache` 的函数（唯一写点 :160 从 `surfaceEntries()` 取原料），二者必须原子失效。
4. **缓存返回内部引用**：`surfaceEntries` 返回 :155 的 `entryCache` 本体，`deriveMessages` 返回 :162 的 `messageCache` 本体，均未拷贝；只有 server.ts:542 做了 `{ seq, ...entry.message }` 浅拷贝。
5. **注释与实现的差异（事实记录）**：session.ts:104 注释写「tool/call 不单独成消息」，实现上并非显式 `case`，而是靠 :148-149 的 `default: break;` 落入默认分支被忽略。行为与注释一致，机制与注释描述不同。

## 4. 关键结论

- `deriveMessages` 不是第二条采集路径，只做 `surfaceEntries().map(e => e.message)`（:160），把 seq 结构信息留给需要的人。
- `surfaceEntries` 在全仓有 3 个消费点：session.ts:160、compact.ts:160、server.ts:542，三者看到同一份可见面。
- 压缩对模型可见的机制：:123-126 把 compaction 事件投影成一条 `role:'user'` 摘要并占 `startSeq` 位置；原区间由 :110-116 的 `hidden` 屏蔽，日志不删（test/session.test.ts:87 断言事件数 +1 印证）。
