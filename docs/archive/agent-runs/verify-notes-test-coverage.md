# 测试覆盖审计：surfaceEntries / deriveMessages / 缓存失效

> 采集方式：`test/**` 全量 grep `surfaceEntries|deriveMessages|invalidate|cache|缓存|history`，并逐个读取
> `test/session.test.ts`、`test/compact.test.ts`、`test/loop.test.ts`、`test/repair.test.ts`、
> `test/orchestrator.test.ts:140-171`、`test/web.test.ts:118-142`。
> 上游 `verify/notes-session-symbols.md` 的符号事实直接采用，未重复探索。

**结论先行**

- 测试中**从未出现过 `surfaceEntries` 字面量**（0 处调用、0 处断言）。
- `deriveMessages` 在 5 个测试文件里共 13 处出现（11 调用 + 2 断言侧），全部是「投影结果内容」断言或「回放一致」断言。
- **缓存机制本身（`entryCache`/`messageCache`、`:77-78` 失效、返回本体）没有任何直接测试**。
  `test/` 下 grep `cache|缓存` 只命中 3 处无关项：`test/approvals.test.ts:69`「决定不缓存」、
  `test/sandbox.test.ts:97/114`「选后端结果缓存」。会话投影缓存零断言。
- 因此「**分工**」与「**必须一起失效**」两个核心论断**均无直接测试证据**，只有内容级的、
  可被弱化实现同样通过的间接旁证。

---

## 1. 直接相关用例清单（用例名 → 实际断言的行为）

### 1.1 `test/session.test.ts`

| 行号 | 用例名 | 与 deriveMessages 有关的实际断言 | 性质 |
|---|---|---|---|
| `:16` | `deriveMessages 从事件日志投影出模型历史` | `:40-42` 角色序列 `['system','user','assistant','tool']`；`:44` `messages[2].toolCalls?.[0].id === 'c1'`；`:45` `messages[3].toolCallId === 'c1'`；`:47` `length === 4`（turn/step 事件不作为消息出现） | 内容正确性 |
| `:50` | `重开会话后投影结果完全一致（回放）` | `:58` 取 `before`；`:60` `assert.deepEqual(reopened.deriveMessages(), before)`；`:61-62` 事件数/meta.id 一致 | 回放一致（新实例，缓存天然 null） |
| `:65` | `压缩用 replace 盖住区间，日志本身不删` | `:82-85` 内容序列 `['sys','摘要：之前在做一件事','最近一句话']`；`:87` 事件数 +1；`:88` 重开后 `length` 一致 | 投影规则 + 回放 |
| `:91` | `撕裂尾部：读取时截断半行并保留完整事件` | 只断言 `store.read` 的 `repaired`/`events.length`（`:100-103`） | 无关 |
| `:106` | `seq 出现空洞视为损坏` | 只断言 `store.read` 抛 `SESSION_CORRUPT` | 无关 |

覆盖口径注意：`:65` 的 `:81` 是该 session 上**第一次**调用，缓存本来就是 null，
压缩前后 `:77/:78` 置 null 对它不起作用。**同实例「先投影 → append → 再投影」在 session.test.ts 中不存在**。

### 1.2 `test/compact.test.ts`

| 行号 | 用例名 | 实际断言 | 性质 |
|---|---|---|---|
| `:37` | `planCompaction：保留尾部、跳过 system、不切在工具配对中间` | `:48-55` 用 `entries()` 手工构造的列表测纯函数 | **不经过 Session / surfaceEntries** |
| `:58` | `planCompaction：保留区以 tool 开头时整体前移，绝不留孤儿 tool 消息` | `:77-89` 多 ratio 循环，纯函数 | 同上 |
| `:92` | `压缩后：可见面变短、摘要占原位、可回放` | `:110` `before = deriveMessages().length`；`:119` `result.compacted === true`；`:120-121` `after.length < before`；`:122-124` `after[0].role==='system'`、`after[1].role==='user'` 且 `^摘要：`；`:127-128` 恰 1 条 `compaction` 事件；`:132-133` 重开 `deepEqual(deriveMessages(), after)` | **唯一「先建缓存 → append → 再投影」的用例**，见 §2.2 |

`:17-26` 的 `entries()` 助手工写 `seq`，绕开了真实投影的 seq 生成（含 `op.startSeq` 规则）。

### 1.3 `test/loop.test.ts`

| 行号 | 用例名 | 实际断言 | 性质 |
|---|---|---|---|
| `:42` | `一轮两步骤：工具调用 → 结果回灌 → 模型收尾` | `:100-104` 角色序列 `['system','user','assistant','tool','assistant']`；`:105-107` toolCalls id / 工具内容 / 收尾文本；`:115` 重开 `deepEqual` | **隐式覆盖 append 后重算**（每步多次投影），见 §2.2 情形 A |
| `:119` | `中断：保留已交付文本，丢弃半截工具调用，轮次标记 aborted` | 断言全走 `session.events`（`:144-155`），未调 deriveMessages | 无关 |
| `:158` | `运行中插话：next-step 输入在下一步生效` | `:195-197` 断言 `user/message` 事件条数与内容；`:171-172` adapter 读 `req.messages` 间接依赖投影，但无显式断言 | 间接 |
| `:200` | `上下文压力超阈值：先自动压缩，再发本次请求` | `:243` `summaries.length === 1`；`:244-246` `surface[0].role==='system'`、`surface[1].content` 匹配 `^摘要：`；`:247` 末条 `'好的。'` | 端到端压缩可见性（只断首尾） |

### 1.4 `test/repair.test.ts`

| 行号 | 用例名 | 实际断言 | 性质 |
|---|---|---|---|
| `:16` | `崩溃恢复：补未配对工具结果、闭合 step 与 turn，且幂等` | `:38-42` repaired/actions；`:46-50` 补出的 `tool/result` 与 `turn/end`；`:53-55` `messages` 末条为 `tool` 且 `toolCallId==='call_1'`；`:58` 二次修复 `repaired===false`；`:61` 重开 `deepEqual(deriveMessages(), messages)` | 修复后投影内容 + 回放 |
| `:64` | `健康的会话不做任何修改` | `:79-80` repaired false、事件数不变 | 无关投影 |

### 1.5 其它文件

| 位置 | 用例名 | 实际断言 |
|---|---|---|
| `test/orchestrator.test.ts:146` | `执行器：按依赖顺序跑，账本记录 usage 与步数` | `:169-170` `Session.open(...).deriveMessages().length >= 2` —— 只证明节点会话落盘，阈值极松 |
| `test/web.test.ts:118` | `Web UI 骨架：首页、建会话、列表、SSE 历史` | `:135` 取 `event==='history'`；`:136` `data.sessionId===id`；`:137` `Array.isArray(data.messages)` —— **只校验类型**，不验 seq、不验内容、不验隔离性 |

---

## 2. 论断 → 测试证据对照

### 2.1 论断「`deriveMessages` 是 `surfaceEntries` 的退化视图（分工）」——**无直接证据**

主张见 `test/explain.md:56-66`、`test/derive.md:9-10`：`deriveMessages() ≡ surfaceEntries().map(e => e.message)`，
不存在第二套投影规则。

现有测试的漏洞：

1. **`surfaceEntries` 零调用**。若有人把 `deriveMessages` 改成独立实现（自带过滤/压缩规则），
   只要内容恰好一致，**全部现有断言仍通过**。
2. **`seq` 从未被断言**。`surfaceEntries` 的全部增量就是 `seq`，而 `test/session.test.ts:68-75`
   注释里手写 `// seq 1`…`// seq 4` 却从不断言；唯一接触 `history` 的 `test/web.test.ts:137` 只判 `Array.isArray`；
   `test/compact.test.ts:17-26` 的 `entries()` 是手工造 seq，绕开真实投影。
3. **三条关键投影规则无针对性用例**（对照 `test/surface.md` 规则清单）：
   - `replace` 区间被 `hidden` 屏蔽：仅在 `test/session.test.ts:65` 经压缩路径间接命中，无独立用例；
   - 空历史 / 空可见面：**无用例**。「`[]` 为真值、空结果也会被缓存」（`test/cache.md:119`、
     `test/surface.md:101`）完全未测；
   - 按 seq 升序 + 摘要占 `op.startSeq` 的排序：只在 `test/session.test.ts:82-85` 的 3 元素场景间接体现，
     **无「compaction 插在中间导致乱序」用例**。

### 2.2 论断「两类缓存必须一起失效」——**无直接证据，间接证据可绕过**

主张见 `test/explain.md` 标题与 §2、`test/cache.md:52`：漏掉 `:77` 或 `:78` 任一，
都会造成「模型上下文是新的、压缩规划/前端历史是旧的」分裂。

根本弱点：**没有任何用例观测缓存对象本身**。全部断言都是 `deepEqual` 内容比较——比较值、不比较引用。

| 弱化实现 | 现有用例是否仍通过 | 说明 |
|---|---|---|
| 删掉两个缓存字段，每次全量重算 | **全部通过** | 无任何性能/引用断言 |
| 只清 `messageCache`（漏掉 `:78`） | 仅 `test/compact.test.ts:92` 会挂 | 情形 B |
| 只清 `entryCache`（漏掉 `:77`） | 仅 `test/loop.test.ts:42` 会挂 | 情形 A |

**情形 A（漏掉 `:77`）—— 唯一间接覆盖**
`test/loop.test.ts:42`：`:49-50` 依据 `req.messages` 末条是否为 `tool` 分流；若 `messageCache` 不清，
第二步骤 `loop.ts:90` 拿到缺 `tool` 消息的旧数组，adapter 走另一分支，`:103`/`:107` 必挂。
但这是**凑巧覆盖**：用例目的是测工具回灌链路，且只断最终内容。若有人改掉 MockAdapter 的分流条件，
覆盖即消失。

**情形 B（漏掉 `:78`）—— 仅一条实现耦合型间接覆盖**
`test/compact.test.ts:92`：`:110` 的 `.length` 调用先建起两条缓存 → `compactSession` 内 `append` →
`:120` 再投影。若 `:78` 漏清，`:160` 会拿旧 `entryCache` 重建出压缩前的 `messageCache`，
`:121` `after.length < before` 失败。它能捕捉情形 B，但依赖 `deriveMessages` 内部 `:160` 的实现细节，
且失败信息不指向缓存。**没有任何用例以显式方式（观测字段 / 引用相等 / 缓存命中）验证「一起失效」这一判断本身。**

**无鉴别力的用例**：`test/session.test.ts:60`、`test/session.test.ts:88`、`test/compact.test.ts:133`、
`test/loop.test.ts:115`、`test/repair.test.ts:61`、`test/orchestrator.test.ts:170` 全都在
`Session.open(...)` 造出的**新实例**上二次投影 —— 新实例缓存天然为 null（`test/surface.md:89` 亦确认
create/open 不读写缓存），对失效逻辑无区分力。

### 2.3 其它「已作为事实陈述、测试零证据」的点

| 事实（出处） | 测试证据 |
|---|---|
| 两方法均返回缓存**本体**（`session.ts:155`/`:162`） | 无。无 `deriveMessages() === deriveMessages()` 之类引用相等断言 |
| 唯一防御性浅拷贝在 `server.ts:542` | `test/web.test.ts:135-137` 只判类型，**不验 seq 字段，不验「改返回值不污染会话」** |
| 空可见面会被缓存（`[]` 为真值） | 无 |
| `appendCompaction` 经 `append` 触发失效（`session.ts:169-175`） | 仅内容级间接覆盖（`test/compact.test.ts:92`、`test/session.test.ts:65`） |
| `entryCache[i].message === messageCache[i]` 的污染风险 | 无 |

---

## 3. 缺口清单（可直接转成待补用例）

1. **`surfaceEntries` 基本契约**：首次调用断言 `seq` 序列与升序 —— 当前 0 覆盖。
2. **「分工」显式化**：同一 session 上 `assert.deepEqual(surfaceEntries().map(e => e.message), deriveMessages())`，
   把 `test/derive.md:10` 的等价式写成断言。
3. **「一起失效」显式化**：`const a = deriveMessages(); append(...); assert.notEqual(deriveMessages(), a)`，
   对 `surfaceEntries()` 同样断言（引用相等是当前唯一能区分「有缓存」与「无缓存」的观测手段）。
4. **失效原子性代理指标**：`append` 后断言两条缓存的返回值引用都变了（间接证明两行都执行）。
5. **返回本体**：`assert.equal(deriveMessages(), deriveMessages())`、`assert.equal(surfaceEntries(), surfaceEntries())`。
6. **SSE `history` 契约**：在 `test/web.test.ts:118` 补 `typeof messages[0].seq === 'number'`，
   以及「修改收到的对象后再次拉取，内容不变」（验证 `server.ts:542` 浅拷贝）。
7. **空历史**：`Session.create` 后立即投影得 `[]`；再 `append` 得 1 条。
8. **投影规则独立用例**：单独测 `hidden`/`replace` 屏蔽与「compaction 插在中间」的排序，
   不借 `compactSession` 端到端（现有唯一路径）。

---

## 4. 确认的事实（供下游直接引用）

- `test/` 中 `surfaceEntries` 出现 **0 次**；`deriveMessages` 出现 13 处：
  `test/session.test.ts:39/58/60/81/88`、`test/compact.test.ts:110/120/133`、
  `test/loop.test.ts:100/115/244`、`test/orchestrator.test.ts:170`、`test/repair.test.ts:53/61`。
- `test/` 中无任何会话投影缓存断言；grep `cache|缓存` 仅 `test/approvals.test.ts:69`、
  `test/sandbox.test.ts:97/114`，与会话无关。
- **「分工」无直接证据**：`seq` 从未被断言，`surfaceEntries` 从未被调用，现有 5 条内容级用例
  （`session.test.ts:16`、`compact.test.ts:92`、`loop.test.ts:42/200`、`repair.test.ts:16`）
  无法区分「单一投影实现」与「两套独立实现」。
- **「一起失效」无直接证据**：漏清 `:77` 仅由 `test/loop.test.ts:42` 偶然捕捉，
  漏清 `:78` 仅由 `test/compact.test.ts:92` 偶然捕捉；均为值断言，失败信息不指向缓存，
  且所有 `Session.open` 二次投影用例对新实例无鉴别力。
- 完全删除双缓存的弱化实现，**全部现有用例通过**。
