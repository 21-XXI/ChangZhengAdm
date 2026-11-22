# 断言统计校验报告

**结论：本步未完成。`verify/asserts.json` 不是真实统计结果，请勿下游使用。**

# 导出函数清单报告（verify/scan-result.json）

**结论：本步未完成 —— 该扫描结果文件从未生成，本报告无可引用数据。**

- `verify/scan-result.json` 不存在（`read` 返回 `[FILE_NOT_FOUND]`）；`verify/` 下只有 `scan.mjs` 与本文件。
- `verify/scan.mjs` 已写好但未执行：`pwsh` 两次调用（`Get-ChildItem verify`、`node verify/scan.mjs`）均返回 `[TOOL_DENIED]（--deny-exec）`。
- 因此按规则记作 **未找到**（不是“扫描到 0 个导出”，而是“结果缺失”）。
- 供后续补跑：`node verify/scan.mjs`（产物键为相对 `src` 的 POSIX 路径，值为导出函数名数组）。
- 提示：`scan.mjs:13` 的正则不做注释遮蔽，会命中注释里的示例 `export function`（`src/tools/exports.ts:7,16`），而 `src/tools/exports.ts` 本身有真实导出，故其条目正确；若要严格口径，改用 `src/tools/exports.ts:374` 的 `exportedFunctionMap`。

## 受阻原因

1. **`scripts/count-asserts.mjs` 不存在**：`scripts/` 目录在当前视图中为空（grep `scripts/**` 扫描 0 个文件）。上游 n1 已确认因写范围限制无法创建该脚本。
2. **本步写范围已收窄为 `verify/**`**：实测写入 `scripts/probe.tmp` 返回 `[FS_SCOPE_DENIED]`（允许：`verify/**`），仍无法补建脚本。
3. **shell 被禁用**：`pwsh` 返回 `[TOOL_DENIED]（--deny-exec）`，无法运行 `node`，也无法用 PowerShell 解析 JSON 做 `ConvertFrom-Json` 校验。
4. **无法可靠离线统计**：`grep` 工具在本环境对 `.ts` 文件的**内容**扫描返回 0 个文件（如 `test/**/*.test.ts` 搜 `assert` 无匹配），仅能靠 `^import .*node:assert` 命中文件路径列，不能据此得出每文件的断言条数。

## 未执行的三项检查

| 检查项 | 状态 |
| --- | --- |
| JSON 可解析 | 未执行 |
| 每项含 `file` 与 `count` 字段 | 未执行 |
| 数组按 `count` 降序 | 未执行 |
| 文件条目总数 | 未知 |

## 解除阻塞所需

- 恢复 `pwsh` 执行权限（去掉 `--deny-exec`），并允许写 `scripts/**`；或
- 直接提供 `scripts/count-asserts.mjs` 的产物，由本步仅做 JSON 校验。

## 附带确认事实

- 测试文件共 **19** 个，均位于 `test/` 根目录，全部在第 1 行 `import assert from 'node:assert/strict';`（`test/acceptance.test.ts:1`、`test/approvals.test.ts:1`、`test/baseline.test.ts:1`、`test/bench.test.ts:1`、`test/compact.test.ts:1`、`test/exports.test.ts:1`、`test/ledger.test.ts:1`、`test/loop.test.ts:1`、`test/mcp.test.ts:1`、`test/orchestrator.test.ts:1`、`test/profile.test.ts:1`、`test/renderers.test.ts:1`、`test/repair.test.ts:1`、`test/sandbox.test.ts:1`、`test/search.test.ts:1`、`test/session.test.ts:1`、`test/tokens.test.ts:1`、`test/tools.test.ts:1`、`test/web.test.ts:1`）。注意：名称含 `bench.test.ts`，而 `package.json:13` 的 test 清单含 `test/bench.test.ts`，二者一致。
