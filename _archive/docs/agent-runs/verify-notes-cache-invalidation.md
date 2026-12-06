# 缓存对象追查：定义 / 键 / 写入 / 失效链（surfaceEntries 与 deriveMessages）

> 范围：`src/**`（`test/**` 仅有 `.md` 笔记与 `compact.test.ts` 的行为断言，无缓存内部断言）。
> 方法：读 `src/core/session.ts` 全文（177 行）＋全仓 grep `messageCache|entryCache|Cache|invalidate|clear|reset|delete`。
> 结论先行：**两条缓存位于同一个 `Session` 实例内，无显式 key、无共享 key 前缀，但共享同一个（且唯一的）失效函数体 —— `append()` 里的相邻两行置 `null`。**

## 1. 缓存对象定义（唯一一处）

`src/core/session.ts`，`export class Session`（`:19`）的私有字段：

| 字段 | 声明 | 类型 | 初值 | 读（命中判定） | 写（回填） | 返回 |
|---|---|---|---|---|---|---|
| `messageCache` | `:28` | `ChatMessage[] \| null` | `null` | `:159` `if (!this.messageCache) {` | `:160` | `:162` 返回本体（无拷贝） |
| `entryCache` | `:29` | `Array<{ seq: number; message: ChatMessage }> \| null` | `null` | `:108` `if (this.entryCache) return this.entryCache;` | `:154` `this.entryCache = slots.map(...)` | `:155` 返回本体（无拷贝） |

两者均 `private` 且 `| null` 哨兵，非 WeakMap、非模块级、非全局、非落盘。

## 2. 键的构成

- **没有 key**。两个方法签名都无形参（`surfaceEntries(): ...` `:107`、`deriveMessages(): ...` `:158`），命中条件就是「字段非 `null`」。
- 因此**不存在 key 前缀**，也谈不上「是否共享同一 key 前缀」：字段名无命名空间语义，缓存作用域 = 实例（`this`）。
- 隐式键 = 「`eventList` 的当前版本」，靠 `append()` 置 `null` 来维持；**无 revision/fingerprint/计数器/时间戳比较**，全仓 grep 未发现 `invalidate` / `fingerprint` / `hash` / `revision` 命名的缓存机制（`tokens.ts:67` 的 `reset()` 作用于 `TokenMeter.baseline`，与本节无关，见 §5）。
- 缓存值内也不带 `seq` 版本戳：`entryCache` 的 `seq` 是**消息来源事件的 seq**（`slot.key`，`:119`/`:154`），是被投影数据的业务字段，不是缓存版本号。

## 3. 写入时机（唯一写点，惰性回填）

| 缓存 | 写点 | 触发条件 | 写入内容 |
|---|---|---|---|
| `entryCache` | `:154` | 首次访问，或上一次 `append` 之后首次访问 `surfaceEntries()` | `slots` 按 `key` 升序（`:153`）排序后 map 成 `{ seq: slot.key, message: slot.message }` |
| `messageCache` | `:160` | `messageCache === null` 时调 `deriveMessages()`；其内部必然再走 `surfaceEntries()`（命中或重算），然后 `map(e => e.message)` 造**新外层数组** | `entryCache` 各条目的 `message` 引用（浅拷贝：外层数组新，元素引用共享） |

写入顺序恒为 `entryCache → messageCache`（`deriveMessages` 只能在 `surfaceEntries` 之后回填）。创建路径 `Session.create`（`:41-51`）/ `Session.open`（`:53-56`）只填 `eventList`，两个字段保持构造初值 `null` → resume/fork 后首次投影必全量重算，**无持久化缓存**。

## 4. 失效调用链（唯一失效点）

**失效函数体：`append()` 内 `:77-78`，相邻两行纯赋值，同一同步段，无 `await`、无 listener 回调介入：**

```
:75 this.eventList.push(event);
:76 this.pending.push(event);
:77 this.messageCache = null;   ← 下游（依赖 entryCache）
:78 this.entryCache   = null;   ← 上游（依赖 eventList）
:79 for (const listener of this.listeners) listener(event);
```

- 失效是**无条件全量**：任何 `append` 都作废两级缓存，包括不产生可见消息的事件（`turn/start`、`step/start`、`step/end`、`turn/end` 等，`default: break` `:148-149`）。无增量失效、无按事件类型的条件判断。
- `append` 是 `Session` 上**唯一**的事件变更入口（`eventList` 只在构造器 `:36` 与 `:75` 被写入），因此也是唯一失效入口。
- **无其它 clear/delete/invalidate**：`flush()`（`:84-88`）、`subscribe()`（`:90-95`）、`get events`（`:58`）、`get lastSeq`（`:62`）都不碰两字段；全仓 grep 未发现外部对缓存的清空调用（字段均 `private`，外部物理上无法直接访问）。

### 4.1 压缩链（唯一需要「先读 → 异步 → 再写」的路径）

```
loop.ts:86   session.append('step/start')        → :77/:78 失效
loop.ts:90   session.deriveMessages()            → 命中/重建 messageCache（+entryCache）
loop.ts:97   await compactSession(...)
compact.ts:160 const entries = session.surfaceEntries()   ← 读到 entryCache 本体，跨 await 存活
compact.ts:168 await summarize(...)              ← 期间 eventList 可变，entries 变陈旧
compact.ts:173 session.appendCompaction(...)
session.ts:170  → append('compaction', ..., {op:'replace', startSeq, endSeq})
session.ts:77-78  messageCache = null; entryCache = null;  ← 两级同批失效
loop.ts:106  deps.meter.reset()                  ← 另一套缓存（§5）
loop.ts:108  messages = session.deriveMessages()  → 重建 entryCache → messageCache
```

`appendCompaction`（`:169-175`）自身不碰缓存，只委派给 `append`，所以「压缩必然使两级缓存同时失效」是由单点失效保证的，不是靠压缩路径额外处理。
注意：`compact.ts:160` 取到的 `entries` 在 `await summarize`（`:168`）期间如需读取即为旧快照 —— 该函数在 `:161` 同步算完 `plan`、`:166` 同步 `slice` 之后才 `await`，因此实际只消费 `plan`/`head`，不依赖 `entries` 的新鲜度。

## 5. 两套缓存的耦合关系（为什么 `:77/:78` 必须成对）

依赖是**单向**的：`eventList → entryCache → messageCache`，`:160` 是两者之间唯一的依赖边（也是 `messageCache` 的唯一数据源）。

- 只失效 `:78`（`entryCache`）不失效 `:77`：`deriveMessages()` 在 `:159` 命中旧 `messageCache`，**不会走到 `:160`**，`entryCache` 被清却不重算；随后直接调 `surfaceEntries()` 的消费方（`compact.ts:160`、`server.ts:542`）会重算拿到新数组 —— 结果是「模型上下文（旧）与压缩规划/前端历史（新）」分裂。
- 只失效 `:77` 不失效 `:78`：`deriveMessages()` 在 `:160` 调 `surfaceEntries()`，后者在 `:108` 命中**旧** `entryCache` → 用旧条目重建 `messageCache`，新消息不可见。
- 两行之间插入任何能让出控制权的代码（`await`/listener 回调里再 `append`），就会出现「`entryCache` 非空 + `messageCache` 空」的半失效窗口。当前 `:77-78` 是纯赋值且 listener 在 `:79` 之后才跑，故安全。

## 6. 各读写点归属（surfaceEntries vs deriveMessages）

| 位置 | 调用 | 读缓存 | 写缓存 | 备注 |
|---|---|---|---|---|
| `session.ts:160` | `surfaceEntries()` | `entryCache`（`:108`，可能重算） | `entryCache`（若未命中，`:154`） | 唯一内部调用；`messageCache` 由 `:160` 回填 |
| `loop.ts:90` | `deriveMessages()` | `messageCache`（`:159`） | `messageCache`/`entryCache`（命中则都不写） | 位于 `:86` `append('step/start')` 之后 → **每步必重算**（O(events)） |
| `loop.ts:108` | `deriveMessages()` | 同上 | 同上 | 压缩后重取，此时两级刚在 `:77-78` 被清 |
| `main.ts:715` | `deriveMessages()` | `messageCache` | 可能 | `/tokens` 估算，无 `append` 前置 → **命中不重算** |
| `execute.ts:95` | `deriveMessages()` | `messageCache` | 可能 | 产物提取，只读遍历 |
| `compact.ts:160` | `surfaceEntries()` | `entryCache` | 可能 | 需要 `seq`；持有结果引用，但不跨 `await` 使用 |
| `web/server.ts:542` | `surfaceEntries()` | `entryCache` | 可能 | 唯一防御性浅拷贝 `{ seq, ...entry.message }`（`toolCalls` 数组仍共享） |

要点：

- **`surfaceEntries` 读写 `entryCache`；`deriveMessages` 直接读 `messageCache`、间接（经 `:160`）读写 `entryCache`。**
- 5 个外部调用点里 4 个走 `deriveMessages`（不产生带 `seq` 视图），2 个走 `surfaceEntries`；两者不共用调用方。
- 所有调用方均**不持有缓存指针**（`loop.ts:108` 是重新赋值，`:90` 的 `messages` 是局部变量），故缓存可在下一轮 `append` 时安全置 `null`；但 `:155`/`:162` 返回本体，误改即污染缓存与事件对象（`assistant/message` 直接复用 `event.data.message`，`session.ts:136-138`）。
- 空结果也被记住：`entryCache = []` / `messageCache = []`，`:108` 判「非 null」、`:159` 判「非 falsy」，空数组为真 → 不重算。
- 生命周期 = `Session` 实例生命周期：无 TTL、无容量上限、无 LRU；`web/server.ts:98-99` 的 `runtimes` 注册表按 `sessionId` 持有 session，使缓存长期存活。

## 7. 参考对照：另一套同名「缓存」但无关

- `src/core/tokens.ts:57` `TokenMeter.baseline`（`{ tokens, messageCount }`）：隐式键 = `messageCount`，即上一次 `deriveMessages().length`（`loop.ts:143` `recordUsage(..., messages.length)`）；失效为 `reset()`（`tokens.ts:67-69`），调用点 `loop.ts:106`、`main.ts:702`。与前两字段**不共享**任何数据结构或失效函数，但二者同步责任落在调用方（压缩后需 `meter.reset()` 才与 `:77-78` 对齐）。
- `test/sandbox.test.ts:97` 的「探测结果缓存」是 sandbox 后端探测，与 Session 投影无关。

## 8. 风险清单（事实性，非建议）

1. 全量失效：任何 `append`（含元数据类事件）都作废两级缓存 → 每步重算是设计取舍，非 bug。
2. 返回本体：`:155`、`:162` 无拷贝，唯一防御点在 `server.ts:542`。
3. 跨 `await` 陈旧快照仅在 `compactSession` 内存在，当前不消费陈旧 `entries`。
4. 无失效守卫：若将来在 `:77` 与 `:78` 之间插入逻辑，或让 `append` 之外的路径改写 `eventList`（如 `store.read` 回填），缓存将静默变陈旧 —— 当前两者均不存在。

## 9. 确认的事实（≤200 字）

- 缓存两字段：`src/core/session.ts:28` `messageCache`、`:29` `entryCache`，均 `private ... | null`，构造后为 null。
- 读/写/返回：`entryCache` 读 `:108`、写 `:154`、返回本体 `:155`；`messageCache` 读 `:159`、写 `:160`、返回本体 `:162`。
- 无显式 key、无 key 前缀、无 fingerprint/revision；命中条件仅「非 null」，作用域为实例。
- 唯一失效点：`append()` 内 `:77`/`:78` 相邻两行置 null，无条件全量，早于 `:79` listener；`appendCompaction`(`:169-175`) 经 `append` 失效。
- 依赖 `eventList → entryCache → messageCache`，`:160` 为唯一依赖边；两缓存**不共享 key**，但**共享同一失效函数体**（同一个 `append`）。
- `surfaceEntries` 读写 `entryCache`；`deriveMessages` 读 `messageCache`、间接读写 `entryCache`。
- 无其它 invalidate/clear/delete；`TokenMeter.baseline`（`tokens.ts:57`，`reset` `:67`）为独立无关缓存。
