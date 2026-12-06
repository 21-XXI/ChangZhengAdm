# surfaceEntries 与 deriveMessages：串行分工、数据合同与共同失效

> 代码位置：`src/core/session.ts`。本文所有行号以该文件为准（共 177 行）。

## 1. 一句话结论

`Session` 没有"消息列表"这个状态。可见面是**从事件日志投影出来的**，分两层串行完成：

```
eventList ──(过滤/归一化)──> entryCache ──(映射/组装)──> messageCache
             surfaceEntries()  :107-156        deriveMessages()  :158-163
```

`deriveMessages()` 不是第二套投影，它是 `surfaceEntries()` 的**退化视图 + 记忆化**（`:160` 唯一写点就是 `surfaceEntries().map(e => e.message)`）。因此两级缓存是**单向派生**关系，必须一起失效。

## 2. 第一层：`surfaceEntries()` —— 条目层：过滤 / 归一化

返回 `Array<{ seq: number; message: ChatMessage }>`：**消息 + 它来自哪个 seq**。

为什么必须带 `seq`：压缩要按 seq 划区间（`compact.ts:154-155` 用 `entries[i].seq` 出 `fromSeq/toSeq`），所以投影不能只交出一个消息数组。

过滤/归一化规则（`:110-151`）：

| 规则 | 实现 |
| --- | --- |
| `surfaceOp.op === 'replace'` 覆盖的 seq 从可见面移除，但事件仍留在日志 | `:110-116` 收 `hidden` 集合；`:127` 跳过 |
| 压缩事件本身投影成**一条 `role:'user'` 的摘要消息**，占据被替换区间的**起点** `op.startSeq` | `:123-126` |
| `tool/call` 不单独成消息（assistant 消息自带 `toolCalls`） | `:128-151` 的 switch 无此分支 |
| 空 assistant 消息跳过（无 content 也无 toolCalls） | `:137` |
| 结果按 `key`（= seq 或 `op.startSeq`）升序 | `:153` |

关键性质：**`replace` 会改变历史的可见性，且是"翻转整个区间"而非尾部追加**，所以结果只能全量重建，不能增量更新——这正是缓存不能做局部更新的根本原因。

## 3. 第二层：`deriveMessages()` —— 消息层：映射 / 组装

```ts
deriveMessages(): ChatMessage[] {          // :158
  if (!this.messageCache) {                // :159 命中判定：非 null
    this.messageCache = this.surfaceEntries().map((entry) => entry.message); // :160
  }
  return this.messageCache;                // :162
}
```

- **不做任何过滤或组装**：规则全部在 `surfaceEntries()`，这里只丢 `seq`。
- 因此 `deriveMessages() ≡ surfaceEntries().map(e => e.message)`。

### 数据合同（两层之间）

1. **单向依赖**：`entryCache` 是 `messageCache` 的唯一上游，`messageCache` 不会反过来影响条目层，也不存在旁路数据源。
2. **同源同规则**：需要位置信息的消费方绕过 `deriveMessages` 直接调 `surfaceEntries()`，但看到的仍是同一套规则，只差投影粒度。
3. **缓存判据是 `null` 哨兵，无显式键**（`:28`、`:29`）：空数组 `[]` 为真值，所以"空结果"也会被记住——这让"漏掉失效"无法靠重算自愈。

### 消费方对照

| 层 | 调用点 | 用途 |
| --- | --- | --- |
| 条目层 `surfaceEntries()` | `compact.ts:160` | 压缩区间计算的数据源（持有数组跨 `await` `summarize` 存活） |
| | `web/server.ts:542` | SSE `history`：`{ seq, ...entry.message }`（唯一防御性拷贝点） |
| 消息层 `deriveMessages()` | `loop.ts:105`、`:123` | 喂给模型的上下文（`:134-139` `llm.stream`）；`:123` 是压缩后重取 |
| | `orchestrator/execute.ts:95` | `extractArtifact`：倒序找最后一条非空 assistant（`:96-101`） |
| | `cli/main.ts:715` | `/tokens` 压力估算 |

## 4. 为什么两个缓存必须一起失效

### 唯一失效点

`:77-78`，位于 `append()` 内部，**成对**置 `null`：

```ts
this.messageCache = null;   // :77
this.entryCache = null;     // :78
```

所有改变可见面的写路径都经过 `append`；`appendCompaction`（`:169-175`）在 `:170` 调 `append`，所以压缩**必然**触发失效。`flush`（`:84-88`）、`subscribe`（`:90-95`）、`events`（`:58-60`）、构造函数（`:31-39` 只 push 事件）都不触碰缓存——它们不改变可见面，也不应该失效。

### 分开失效各自会怎样

`messageCache` 是从 `entryCache` 派生的：**只清 `messageCache`** 会让 `entryCache` 残留旧值，而 `surfaceEntries()` 在 `:108` 命中缓存后直接返回并跳过整个重算；**只清 `entryCache`** 会让持有旧 `messageCache` 的调用方继续吐旧消息。两种单边失效都会让两层给出不同历史。

### 场景 1：压缩后摘要缺失、旧区间仍可见（`entryCache` 残留、`messageCache` 已清）

路径：`compact.ts:173` `appendCompaction` → `session.ts:170` `append`。若只执行 `:77` 不执行 `:78`：
- `loop.ts:123` 的 `deriveMessages()` 未命中 `:159` → 调 `:160` `surfaceEntries()` → 命中 `:108` 的旧 `entryCache` → 取回**压缩前**历史。
- 后果：模型收到未压缩的旧历史（`loop.ts:136`），日志里却已有 `compaction` 事件；下一步会重复压缩同一 `[fromSeq,toSeq]`。
- 且 `flush`（`compact.ts:174`）已把该事件写盘，重开会话后得到短历史，与内存中的长历史不一致 —— 违反 `test/compact.test.ts:132-133` 的"回放一致"断言。

### 场景 2：SSE `history`、`/tokens`、`extractArtifact` 三者看到不同历史（只清 `entryCache`、`messageCache` 残留）

若只执行 `:78` 不执行 `:77`：
- `web/server.ts:542` 走 `surfaceEntries()` → 未命中 → 重算 → 看到新的 **N+1** 条；
- `cli/main.ts:715` 与 `execute.ts:95` 走 `:159` → **命中旧 `messageCache`** → 仍是旧的 **N** 条；
- `loop.ts:105`/`:123` 喂给模型的消息也是旧的 N 条；
- `extractArtifact`（`execute.ts:96-101`）倒序找最后一条非空 assistant，会导出**上一轮的旧回答**。

### 设计层原因

`session.ts:97-105` 的注释已点明 `replace` 会改写历史可见性：它不是在尾部追加，而是把区间从可见面移除、并在起点插入摘要。这意味着投影结果**任何位置都可能变化**，不存在"只追加一条"的增量更新空间。缓存无显式键（只有 `null` 哨兵），也没有版本号可比对，所以唯一正确的做法是在唯一写入口 `append` 处**一次性作废两层**，让下一次读各自重建。这也是 `verify/cache-invalidation.test.ts:35-39` 要求 `append` 后两者同为 `null`、`:127` 强调"若 `entryCache` 残留旧值会出现'压缩没生效'"的原因。

## 5. 附：一个易混点

`:4` 的类注释说"消息每次由 `deriveMessages()` 从事件日志投影出来"。严格说投影发生在 `surfaceEntries()`（`:107-156`），`deriveMessages()` 只做取字段 + 记忆化。行为描述没错，粒度上需要区分。
