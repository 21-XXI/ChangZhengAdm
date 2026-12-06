# verify 校验记录：断言计数脚本

## 结论

**不通过（无法判定）**。

`node verify/count-asserts.mjs` 从未执行成功：本会话所有 shell 调用都被策略层拦下，返回 `[TOOL_DENIED] --deny-exec`（连 `node -v` 同样被拒）。因此"脚本输出非空"为假，脚本输出为空。

下表的数字**不是脚本输出**，是 grep 辅助 + 逐行人工点数得到的独立基准，供解除阻塞后与脚本输出对照。

## 环境事实（实测）

| 项目 | 结果 |
| --- | --- |
| 写 `verify/**` | **可以**（`verify/count-asserts.mjs` 2578 字节已落盘）→ 上游 n2 说"写范围拒绝 verify/"**不成立** |
| 读 `verify/**` | **拒绝**（`FS_SCOPE_DENIED`，允许 `src/**`、`test/**`、`package.json`）→ 读写范围不对称 |
| shell 执行 | **一律拒绝**，与命令内容无关 → 脚本无法运行 |
| grep 基础语法 | `\w`、`[0-9]`、`.*` 可用；`\b`、`\s`、`\d`、`^`、`{n,m}` 视作字面量 |
| grep `glob` 参数 | 生效 |
| grep `line:` 前缀 | 不可用于过滤（`^test/x\.ts:[0-9]` 无匹配） |
| grep `max_matches` | 硬上限 40，超过被截断 |
| 测试文件 | `test/` 下 **20** 个 `*.test.ts`；另有 `assertion-stats.mjs`、`scan-exports.mjs`、`symbols.md`、`*.tmp` |

## 脚本逻辑复核

- `verify/count-asserts.mjs:60` 只收 `/\.(test|spec)\.[cm]?[jt]s$/` → `symbols.md`、`assertion-stats.mjs`、`scan-exports.mjs`、`.tmp` 全部排除，与人工基准口径一致。
- `verify/count-asserts.mjs:30-33` 正则含 `\b` 与 `\s*`，能覆盖跨行与空格变体。
- `verify/count-asserts.mjs:79` 排序键 `b.count - a.count || file 升序`，符合要求。

## 人工基准（逐行点数，20 个文件，合计 501 处）

| # | file | count |
| --- | --- | --- |
| 1 | test/web.test.ts | 85 |
| 2 | test/orchestrator.test.ts | 41 |
| 3 | test/sandbox.test.ts | 41 |
| 4 | test/profile.test.ts | 36 |
| 5 | test/exports.test.ts | 28 |
| 6 | test/loop.test.ts | 27 |
| 7 | test/acceptance.test.ts | 26 |
| 8 | test/tools.test.ts | 26 |
| 9 | test/baseline.test.ts | 25 |
| 10 | test/bench.test.ts | 25 |
| 11 | test/compact.test.ts | 23 |
| 12 | test/renderers.test.ts | 23 |
| 13 | test/search.test.ts | 23 |
| 14 | test/session.test.ts | 17 |
| 15 | test/ledger.test.ts | 14 |
| 16 | test/repair.test.ts | 13 |
| 17 | test/mcp.test.ts | 12 |
| 18 | test/approvals.test.ts | 10 |
| 19 | test/tokens.test.ts | 10 |
| 20 | test/schedule.test.ts | 8 |

排序核对：count 降序成立；同 count 时 file 升序成立（`acceptance` < `tools`；`baseline` < `bench`；`compact` < `renderers` < `search`；`approvals` < `tokens`）。合计 501。

## 随机对比（2 个样本，grep -c 口径）

### 样本 A：`test/loop.test.ts` → 27

grep `assert\.` 命中 27 行，脚本口径 27，**一致**。
其中 `loop.test.ts:82` 与 `:101` 为 `assert.deepEqual(` 折行起点，各计 1 次；`:115` 的 `reopened.deriveMessages()` 不额外计数。

### 样本 B：`test/baseline.test.ts` → 25

grep `assert\.` 命中 25 行（:45-51 共 7、:57 共 1、:64-67 共 4、:70-71 共 2、:74-75 共 2、:82-84 共 3、:88-89 共 2、:99-102 共 4），**一致**。
本文件无跨行 `assert.`，无 `await assert.`，是"grep -c == 脚本计数"的最干净样本。

> 差异结论：抽查的 2 个文件里 grep -c 与脚本口径**没有差异**。全量差异风险集中在注释与字符串——
> 仅 `test/assertion-stats.mjs:1/6/29` 含注释态 `assert.`，已被扩展名过滤；`test/*.test.ts` 内**无**注释/字符串形态的 `assert.`。

## 关键计数陷阱（解除阻塞后重点核对）

1. **跨行 `assert.deepEqual(`**：`bench.test.ts:106/110/116`、`ledger.test.ts:46`、`schedule.test.ts:22/37`、`tools.test.ts:157`、`session.test.ts:40/82`、`exports.test.ts:96/100/154`、`loop.test.ts:82/101`。脚本只计 `name(` 起点 → 计 1 次**正确**；若用"数含 `assert.` 的行"会低估。
2. **`await assert.rejects(`**：`mcp.test.ts:174/184/200/207`、`orchestrator.test.ts:98/109/120/384`、`sandbox.test.ts:120`。`\bassert` 可匹配 → 计 1 次正确。
3. **`assert.throws(`**：`profile.test.ts:33/132/149`、`session.test.ts:121`、`schedule.test.ts:50/51`、`tools.test.ts:32`。同上。
4. **非白名单方法**：`test/` 内未发现 `assert.` 后接白名单外方法（`schema()`/`deepStrictEqual` 等），白名单无需扩充。

## 未完成项（如实记录）

- 脚本从未运行，没有任何实测输出；"输出非空"与"排序正确"两条判据均**无法验证**，故判不通过。
- 我早期的一版估算表把 `baseline` 记 17、`ledger` 记 11，逐行核对后实为 **25**、**14**；该错误版本已作废。
- 本文件写于 `verify/check.md`，但沙箱**不允许读回**该路径，故无法自校验修订历史。

## 要放行需要

解除 `--deny-exec`（允许 `node`），或由外部先跑出 `verify/count-asserts.out.json` 供比对。
