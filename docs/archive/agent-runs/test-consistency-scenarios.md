# 若 entryCache / messageCache 不「一起」失效，会产生的不一致场景

结论先行：两个缓存必须**在同一次 `append()` 内成对置 null**（`src/core/session.ts:77-78`）。
任何单边失效或分开失效，都会让两个投影在同一时刻描述**不同的可见面**。

---

## 场景 1 —— 压缩后「摘要缺失 + 旧区间仍可见」（entryCache 残留、messageCache 已清）

**触发路径**
1. `loop.ts:105` `deriveMessages()` 把两级缓存填满（`session.ts:159→160→108→154`）。
2. 压力超阈值 `loop.ts:111` → `compactSession` → `compact.ts:173` `appendCompaction(summary, fromSeq, toSeq)`
   → `session.ts:170` `append(..., {op:'replace', startSeq, endSeq})`。
3. `append()` 落事件 `session.ts:75`，随后只有 `messageCache = null`（`:77`），**`entryCache` 仍持有旧数组**（`:78` 缺失）。
4. `loop.ts:123` `messages = session.deriveMessages()` → `:159` 未命中 → `:160` 调 `surfaceEntries()`
   → `:108` **命中旧 entryCache**，返回**压缩前**的条目（被 replace 的区间仍可见、摘要条不存在）。

**不一致的具体数据**
- 模型实际收到的 `messages`（`loop.ts:136`）= 压缩前的完整历史，但日志里已经有 `compaction` 事件（`session.ts:170-174`）。
  即「日志说压缩了、模型看到的历史没压」——下一次 `meter.pressure`（`loop.ts:110`）会再次超阈值，
  在 `planCompaction`（`compact.ts:161`，对旧 entries 计算）上**再次压出同样区间**，产生第二条 `compaction` 事件覆盖同一 `[fromSeq,toSeq]`。
- 持久化与内存分叉：`flush()` 已把 `compaction` 写入 JSONL（`compact.ts:174`），
  重开会话（`session.ts:53-55`，构造函数只 push 事件、不建缓存 `:35-38`）后 `deriveMessages()` 得到的是**压缩后**的短历史；
  当前进程内存里是压缩前的长历史。两者不等 → 违反 `test/compact.test.ts:132-133` 的回放一致性断言
  （`assert.deepEqual(reopened.deriveMessages(), after)`）。

**佐证**
- `src/core/session.ts:102-103` 注释：`surfaceOp.replace` 覆盖的区间从可见面移除、压缩事件投影成一条摘要消息。
- `src/core/session.ts:124`：摘要条挂在 `op.startSeq` 位置，长度/顺序与旧数组完全不同 → 旧缓存不可复用。
- `verify/cache-invalidation.test.ts:112-128`：压缩后断言 `entriesAfter.length === 2`、
  `entriesAfter[1].message.content === '摘要：…'`；注释 `:127` 明确「若 entryCache 残留旧值会出现『压缩没生效』」。
- `src/core/compact.ts:160`：`surfaceEntries()` 是区间计算的**数据源**；若它返回旧数组，
  `planCompaction` 会在已被隐藏的 seq 上算区间。

---

## 场景 2 —— SSE `history` 与 `/tokens`、`extractArtifact` 看到不同历史（只失效 entryCache、messageCache 残留）

**触发路径**
1. 缓存填充：`web/server.ts:542` `surfaceEntries()` 与 `loop.ts:105` `deriveMessages()` 都命中。
2. 发生任意一次数据追加（用户输入 `loop.ts:79`、工具结果 `loop.ts:249`、`repair.ts:60`，甚至噪声 `turn/start` `loop.ts:77`）。
3. 假设只置空 `entryCache`（`:78`）、`messageCache` 残留（`:77` 缺失）：
   - `web/server.ts:542` → `surfaceEntries()` 未命中 → 重算 → **含新条目的 N+1 条**，并回写 `entryCache`（`:154`）。
   - `cli/main.ts:715` `/tokens` 与 `orchestrator/execute.ts:95` `extractArtifact` → `deriveMessages()` → `:159` **命中旧 messageCache** → **N 条旧历史**。
4. `loop.ts:105/123` 的模型输入同样是旧的 N 条。

**不一致的具体数据**
- 同一次 `append` 之后：Web 端 SSE `history`（`{seq, ...message}` 浅拷贝，`web/server.ts:542`）已能看到 seq=N+1 的新消息；
  但该会话的模型上下文（`loop.ts:136 messages`）、token 估算（`cli/main.ts:716`）、artifact 提取（`execute.ts:94-102`）都停在 N 条。
  界面上出现了新消息，模型却没看到它 → 「消息已显示但回答无关」。
- `extractArtifact` 倒序找**最后一条非空 assistant**（`execute.ts:96-101`）：刚 append 的
  `assistant/message`（`loop.ts:183/197/212`）本应成为 artifact，但旧 `messageCache` 看不到它，
  于是导出的是**上一轮的旧回答**。
- 若 `entryCache` 已被 `:154` 回写为新数组，而 `messageCache` 仍是旧数组，
  下一次调用链若先命中 `:159` 就拿到旧值、若绕过则拿到新值 —— 同一会话的历史长度在不同调用间**来回跳变**，
  依赖「返回本体」的引用相等（`session.ts:155/162`，`verify/cache-invalidation.test.ts:68-69`）不再成立。

**佐证**
- `src/core/session.ts:160`：`messageCache` **唯一**来源是 `surfaceEntries()`，二者单向派生；
  派生源更新而派生结果不清，两者必然互相矛盾（唯一依赖边）。
- `src/core/session.ts:67` 注释：`append` 是「追加一个事件」的唯一入口，两种失效必须原子地发生在这里。
- `verify/cache-invalidation.test.ts:35-39` `assertBothInvalid`：append 之后**要求两个都必须是 null**；
  把 `:78` 挪走会直接违反 `:37-38` 两条断言。
- `verify/cache-invalidation.test.ts:2`：该测试的主题就是「一次数据变更后，surfaceEntries 与 deriveMessages 的缓存必须同时失效」。

---

## 场景 3（补充）—— 噪声事件会放大不一致窗口，且禁止做增量失效

`turn/start`、`step/*`、`turn/end` 等事件不产生可见条目（`session.ts:148-149` `default: break`），
但 `append` 仍**无条件**失效两个缓存（`:77-78`）。
若改成「只在投影结果变化时失效」，需在 `append` 里预判 `surfaceOp`/`type`；
而 `{op:'replace'}` 事件（`:123-127`）的**目标区间是历史已存在条目**，无法用「本次事件是否可见」做增量判断 ——
这正是 `:77-78` 必须无条件成对清空的理由。

---

## 证据列表（可直接引用）

| # | 事实 | 位置 |
|---|---|---|
| 1 | 两个缓存字段，均为 `null` 哨兵，无显式版本号/seq 键 | `src/core/session.ts:28-29` |
| 2 | 唯一失效点，**成对**且紧邻 | `src/core/session.ts:77-78`（append 内，`:75-79`） |
| 3 | entryCache 唯一写点 / 读点 | 写 `src/core/session.ts:154`；读 `:108`、`:155` |
| 4 | messageCache 唯一写点 / 读点 | 写 `src/core/session.ts:160`；读 `:159`、`:162` |
| 5 | messageCache 由 entryCache 派生（唯一依赖边，单向） | `src/core/session.ts:160` |
| 6 | `replace` 语义：隐藏历史区间 + 摘要条占 startSeq | `src/core/session.ts:110-116`、`:123-127` |
| 7 | 压缩经 append 写事件 → 同样触发成对失效 | `src/core/session.ts:169-175`（`:170` 调 `append`） |
| 8 | 压缩取旧可见面做区间计算（entryCache 旧值会污染 plan） | `src/core/compact.ts:160-161` |
| 9 | 压缩后 loop **重新**取 messages（依赖失效生效） | `src/core/loop.ts:120-124` |
| 10 | SSE history 只读 entryCache 本体的浅拷贝 | `src/web/server.ts:542` |
| 11 | 另两个消费方只读 messageCache | `src/orchestrator/execute.ts:95`、`src/cli/main.ts:715` |
| 12 | 注释：replace 改写可见性、投影必须交出位置 | `src/core/session.ts:97-105` |
| 13 | 注释：压缩只追加、回放确定 | `src/core/session.ts:165-168` |
| 14 | 测试：append 后两者都必须为 null | `verify/cache-invalidation.test.ts:35-39`、`:75` |
| 15 | 测试：压缩后 entry/message 均需更新且互相一致 | `verify/cache-invalidation.test.ts:112-131`（注释 `:127`） |
| 16 | 测试：压缩后重开回放须与内存一致 | `test/compact.test.ts:120-133` |
| 17 | 测试：只读不触发失效（失效只由 append 引起） | `verify/cache-invalidation.test.ts:134-147` |

> 未核实项：`test/explain.md`（被 `verify/cache-invalidation.test.ts:4` 引用）在工作区内未找到，故未引用其内容。
> 注：本文件写在 `test/` 下，因为写入范围限制为 `src/**`、`test/**`、`package.json`、`tsconfig.json`。
