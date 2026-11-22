# 归档：agent 运行产物

这些文件**不是项目文档**，是 2026-11-21 用本项目的编排功能跑调查任务时，agent 写进仓库的
调查报告与验证笔记。

## 为什么要归档

它们原本落在源码目录里：

| 原位置 | 现在 |
|---|---|
| `src/core/session.md` | `src-core-session.md` |
| `test/cache.md`、`test/explain.md`、`test/derive.md`、`test/surface.md`、`test/symbols.md`、`test/consistency-scenarios.md` | `test-*.md` |
| `verify/*.md` | `verify-*.md` |
| `verify/*.mjs`、`verify/*.ps1`、`verify/*.ts`、`verify/*.json`、`verify/*.txt` | `verify-scripts/`（原样保留） |

其中一个文件（`test-explain.md`）自己在开头写了原因：

> 落点说明：内容原本要写到 `verify/explain.md`，但沙箱只允许写 `src/**`、`test/**`

——说明当时节点 profile 的写权限和任务要求的落点不一致，是**配置问题的证据**，所以保留原文，
只移动位置，不改内容。

## 内容说明

- `test-*.md`：对 `session.ts` 的 `surfaceEntries` / `deriveMessages` 等机制的分析
- `verify-*.md`：对上面这些结论的"可执行验证"计划与报告
- `src-core-session.md`：同一主题的早期版本

这些结论现在大多已经固化进 `src/core/session.ts` 的注释与 `test/session.test.ts`，
所以本目录只作历史留档，**不再维护**。
