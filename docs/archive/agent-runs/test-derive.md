# deriveMessages：输入、依赖与链路位置

> 落点说明：任务要求的 `verify/derive.md` 被沙箱拒绝（允许范围仅 `src/**`、`test/**`、`package.json`、`tsconfig.json`），故与 n1 一致改落 `test/derive.md`，内容等价，可直接移入 `verify/`。
> 行号基于当前工作区文件内容：`src/core/session.ts` 共 177 行、`src/core/loop.ts` 共 263 行、`src/core/compact.ts` 共 178 行。
> 上游清单见 `test/symbols.md`（n1 产物）。

## 1. 结论先行

- `deriveMessages` **没有第二套派生逻辑**：它是 `surfaceEntries()` 的一层「去壳 + 记忆化」封装（`session.ts:158-163`）。
- 它**强依赖** `surfaceEntries()` 的输出：唯一写点 `session.ts:160` 就是 `surfaceEntries().map(e => e.message)`，即丢掉 `seq`、只留 `message`。
- 因此它从**同一份输入**派生：`Session.eventList`（`session.ts:24`）+ 每条事件的 `surfaceOp`（`session.ts:73`），经四条投影规则得到可见面。
- 它在链路中属于**纯读侧**：既是模型请求的上下文来源（`loop.ts:90/108`），也被 CLI 预算估算（`main.ts:704`）与 orchestrator 产物提取（`execute.ts:95`）复用；**不参与落盘、不写事件**。

## 2. 函数体逐行

`src/core/session.ts:158-163`：

```ts
deriveMessages(): ChatMessage[] {
  if (!this.messageCache) {                                  // :159 读缓存
    this.messageCache = this.surfaceEntries().map((entry) => entry.message);  // :160 唯一写点
  }
  return this.messageCache;                                  // :162 返回内部数组本体（无拷贝）
}
```

| 行号 | 行为 | 事实 |
| --- | --- | --- |
| :158 | 签名 | 无参数、无副作用；返回 `ChatMessage[]`（非 readonly） |
| :159 | 缓存读 | `messageCache` 声明于 :28，初值 `null` |
| :160 | 派生 | 唯一调用 `surfaceEntries()` 的位置；`map` 只取 `entry.message`，**丢弃 `seq`** |
| :162 | 返回 | 返回缓存数组**本体**，调用方拿到共享引用，非副本 |

派生规则全部落在 `surfaceEntries()`（`session.ts:107-156`），`deriveMessages` 不新增任何规则：

| 规则 | 行号 | 效果 |
| --- | --- | --- |
| 收集被 replace 覆盖的 seq | :110-116 | 闭区间 `startSeq..endSeq` 进 `hidden` |
| compaction 事件 → 一条 user 摘要，占 `startSeq` 位 | :121-126 | `{ role:'user', content: data.summary }` |
| `hidden` 内事件跳过 | :127 | 被盖住的原始事件不进可见面 |
| `user/message` | :129-131 | → `role:'user'` |
| `system/message` | :132-134 | → `role:'system'` |
| `assistant/message` | :135-140 | 空 content 且无 toolCalls 时跳过（:137），否则整条 message 原样带入（toolCalls 随消息） |
| `tool/result` | :141-147 | → `{ role:'tool', toolCallId: data.callId, content }` |
| 其它类型（`tool/call`、`turn/start`、`step/start`…） | :148-149 | `default: break` 忽略 |
| 按 seq 排序 | :153 | 保证可见面时间序 |
| 写 `entryCache` | :154 | 唯一写点 |

## 3. 输入是什么，依赖 surfaceEntries 到什么程度

| 项 | 事实 |
| --- | --- |
| 直接输入 | `surfaceEntries()` 返回的 `Array<{seq, message}>`，**无其它参数** |
| 间接输入 | `eventList`（`session.ts:24`，只经 `append` :75 增长）+ `surfaceOp` |
| 是否依赖 surfaceEntries 输出 | **完全依赖**，无降级分支；`surfaceEntries` 变则 `deriveMessages` 必变 |
| 信息损失 | `seq` 在 :160 被丢弃；需要位置信息的消费方（压缩规划 `compact.ts:160`、SSE 历史 `server.ts:542`）**绕过 deriveMessages 直接调 surfaceEntries** |
| 缓存耦合 | `messageCache` 与 `entryCache` 在 `append` 内 :77/:78 相邻原子置 null；`messageCache` 是 `entryCache` 的函数，故必须同步失效 |
| 失效完整性 | 所有改变可见面的写路径都过 `append`；`appendCompaction`(:169-175) 内部调用 `append`，压缩必然失效。`flush`(:84-88)/`subscribe`(:90-95)/`events`(:58-60)/`lastSeq`(:62-64) 不失效（不改 eventList） |
| 返回引用风险（事实） | 两者均返回内部本体（:155、:162）。现有 4 个 `deriveMessages` 调用方**均只读**（见 §4），未发现就地 `push/splice/sort`；唯一防御性拷贝在 `server.ts:542` 的 `{ seq, ...entry.message }`，而它走的是 `surfaceEntries` |

## 4. 调用方（全仓 4 处，均只读）

| 文件:行号 | 代码 | 用途 | 是否改写结果 |
| --- | --- | --- | --- |
| `src/core/loop.ts:90` | `let messages: ChatMessage[] = session.deriveMessages();` | 每步取模型上下文，传入 :119-124 `llm.stream({ model, messages, tools: schemas, signal })` | 仅变量重新指向（:108），**不就地修改** |
| `src/core/loop.ts:108` | `messages = session.deriveMessages();` | :105 `if (result.compacted)` 分支内、:106 `meter.reset()` 后重取，供本步请求 | 重新赋值，非 mutation |
| `src/cli/main.ts:704` | `const messages = session.deriveMessages();` | `/tokens` → :705 `meter.pressure(messages, registry.schemas(), contextWindow)` 估算压力 | 只传给估算函数（`tokens.ts:44` `estimateConversation` 累加） |
| `src/orchestrator/execute.ts:95` | `const messages = session.deriveMessages();` | `extractArtifact`（:94-104）：尾部倒序找最后一条非空 `assistant` 文本，截断到 `maxChars=3000` | 只读遍历 `length`/`[i]`；`slice` 作用于字符串 |

被调用方（deriveMessages 内部）：仅 `surfaceEntries()`（`session.ts:107`）。

写入侧（与读侧相对，决定可见面内容）：`loop.ts:70/72/76/86/167/181/196/204/210/233/242/259`，其中**可见面相关**的是 :72（user/message）、:76（可选 system/message，受 `HARNESS_TURN_CONTEXT=1` 控制）、:196（assistant/message）、:210（tool/call，仅落日志）、:233（tool/result）；`repair.ts:60` 追加 `tool/result` 修复（同样触发失效，`test/repair.test.ts:53-61` 断言修复后投影与回放一致）；`compact.ts:173` 经 `appendCompaction`。

## 5. 在渲染 / 上报链路中的位置

请求侧（唯一真实「发给模型」的路径）：

```
append 写入 eventList (:75)
   ↓ 失效 :77/:78
runTurn 每步 (loop.ts:84)
   ↓
loop.ts:90  deriveMessages()  ──┐
   ↓ 超阈值(:96)                 │ 同一份可见面
compact.ts:160 surfaceEntries() ─┘
   ↓ compactSession :173 appendCompaction → 回 :77/:78 失效
loop.ts:108 deriveMessages()（压缩后重取）
   ↓
loop.ts:119-124 llm.stream({ messages, tools, signal })   ← 消息序列在此离开进程
```

上报 / 展示侧（**不走** deriveMessages，而是直接导出带 seq 的可见面）：

```
web/server.ts:539-543  sse(res,'history',{ messages: surfaceEntries().map(e => ({seq, ...e.message})) })
```

- 该 SSE `history` 是**订阅建立时的一次性快照**（`stream()` :528-549）；后续增量经 `runtime.clients`（:545 `runtime.clients.add(res)`）推送，不重新投影。
- 即：**模型看到「无 seq 的 message 数组」（deriveMessages），前端历史看到「带 seq 的条目」（surfaceEntries）**，同源同规则，仅投影粒度不同。

旁路读侧：
- `main.ts:704` 预算估算（显示层）；
- `execute.ts:95` 编排产物（喂给下游节点上下文）；
- `execute.ts:79-92` `sumUsage` 统计 token 与大模型步数，走的是 `session.events` **原始日志**而非可见面 —— 用量统计与可见面投影是两条独立路径（压缩不会改变已发生的用量统计）。

## 6. 与注释的差异（事实记录）

- `session.ts:4`「消息每次由 deriveMessages() 从事件日志投影出来」：与行为一致，但严格说投影发生在 `surfaceEntries`，`deriveMessages` 只做取字段 + 记忆化。
- `session.ts:104`「tool/call 不单独成消息」：行为正确，但机制是 :148-149 的 `default: break` 兜底，而非显式 `case 'tool/call'`。
- 「每次」应为「缓存未命中时」：命中 :159 后不再重算，靠 :77/:78 失效保证新鲜度。

## 7. 测试对上述结论的印证

| 测试 | 断言的事实 |
| --- | --- |
| `test/session.test.ts:39-47` | 角色序列 `['system','user','assistant','tool']`，共 4 条；toolCalls 与 toolCallId 配对 → 印证 §2 投影规则 |
| `test/session.test.ts:81-87` | 压缩后 `['sys','摘要：…','最近一句话']`，事件数 +1 → 印证 :121-126 摘要占位 + 日志不删 |
| `test/session.test.ts:58-60`、`test/loop.test.ts:115`、`test/compact.test.ts:133`、`test/repair.test.ts:61` | `Session.open` 回放后 `deepEqual` 一致 → 印证 §1「同一份输入、确定性投影」 |
| `test/compact.test.ts:110-124` | 压缩后长度变小、`after[1]` 为 user 且以 `^摘要：` 开头 → 印证压缩对模型可见面的唯一改动形式 |
| `test/loop.test.ts:244-247` | 端到端压缩后首条 system、次条摘要、末条「好的。」 |
| `test/repair.test.ts:53-55` | 修复后末条为 `tool` 且 `toolCallId === 'call_1'` → 印证 repair 通过 append 生效 |
