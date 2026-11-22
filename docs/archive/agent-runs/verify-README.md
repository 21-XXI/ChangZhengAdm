# verify/：n4 结论的证据测试

本目录存放对 `test/*.md` 文档结论的**可执行验证**，与 `test/` 下的既有测试分开。

## 运行方式（重要）

`package.json:13` 的 `test` 脚本是**显式文件列表**，不是 glob，因此 `npm test` **不会自动收集**本目录。

```powershell
# 单独运行本目录的全部验证
node --test --test-isolation=none verify/*.test.ts

# 或指定文件（PowerShell 不展开 glob 时）
node --test --test-isolation=none verify/cache-invalidation.test.ts
```

若要纳入 `npm test`，需把该文件路径追加到 `package.json:13` 的列表末尾。

测试会在 `.harness/test-sessions/` 下创建临时目录（与 `test/session.test.ts:9-14` 同一约定）。

## 文件

### `cache-invalidation.test.ts`

验证 n4 文档 `test/explain.md` §2.1–2.3 的核心结论：

- **唯一失效点**是 `src/core/session.ts:77-78` 两行紧邻的 `messageCache = null` / `entryCache = null`。
- `messageCache` 唯一数据来源是 `surfaceEntries()`（`session.ts:160`），依赖单向 `eventList → entryCache → messageCache`。
- `appendCompaction` 不自己碰缓存，只经 `append`（`session.ts:170`），故压缩路径同样被覆盖。

三个用例：

1. **append 后两级同时失效并返回新值** —— 先填充两级缓存并确认「命中返回同一引用」，`append` 一次后断言两个缓存字段均为 `null`，再读时 `surfaceEntries`/`deriveMessages` 都返回新数组（长度 +1、内容含新条目、引用与旧数组不同）。
2. **appendCompaction 路径** —— 压缩 `seq 2..4` 后断言两级同时置空，且重算结果为 `[sys, 摘要]`，摘要占据 `op.startSeq`（`session.ts:124`）；若 `entryCache` 残留旧值，将复现文档所述「压缩看起来没生效」。
3. **只读投影不触发失效** —— 无 `append` 时重复调用返回同一引用，证明缓存不被误清。

观察手段：`messageCache`(`session.ts:28`)、`entryCache`(`:29`) 是 TS `private`，仅编译期约束，运行时是普通字段，测试直接读取以判定「是否已失效」。**不修改任何源码。**

## 运行状态

- 本会话中 shell 执行被策略拒绝（`--deny-exec`），**上述测试未能实际执行**。
- 已做逐行静态核对（源码 `session.ts:28/29/77/78/108/124/154-155/159-163/170` 与 `events.ts:22-38`、`store.ts` 引入路径），断言与实现一致，预期通过。
- 结论：n4 文档中的结论**未被推翻**，也**尚未取得运行时的独立证据**；待可执行环境时运行上述命令确认。
