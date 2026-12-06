# 文档索引

当前版本：2026-12-06 · 1.0.0 · 344 个测试全绿 · 源码约 25,136 行。

## 当前文档

| 文档 | 内容 |
|---|---|
| [../README.md](../README.md) | 项目是什么、怎么跑 |
| [architecture.md](architecture.md) | 内核/插件/数据流/任务图/配置 |
| [plugins.md](plugins.md) | 插件清单、API、创建与维护 |
| [agent-router.md](agent-router.md) | Codex / DSH / 自定义 CLI agent |
| [ui.md](ui.md) | 视图、会话轨、输入区、上下文检查器、卡册 |
| [ui-copy.md](ui-copy.md) | tips/提示文案源码索引 |
| [memory-rl.md](memory-rl.md) | 事件记忆库、奖励与 RL 门控、工具自迭代 |
| [development.md](development.md) | 测试、构建、提交检查 |
| [../desktop/README.md](../desktop/README.md) | 桌面壳、运行期路径、打包 |
| [_archive/README.md](../_archive/README.md) | 历史资料归档 |

## 历史归档

`_archive/docs/legacy-2026-11-22/` 保存已被当前实现取代的设计与审计：

- `modes.md`：旧 profile/角色/三种模式说明；现已被 Agent 配置、动态节点 role 取代。
- `audit.md`：M42 功能审计；含已删除的 profile/role 兼容层。
- `milestones.md`：M19–M42 里程碑；历史记录，不再作为当前事实。
- `architecture.md`：旧分层；现以内核 + 插件为准。
- `ui.md`：旧五视图/profile 配置台；现以 Agent/插件/会话轨为准。

另有更早归档：

- [plan-v1.md](../_archive/docs/plan-v1.md)
- [2026-11-21-changzheng-adm.md](../_archive/docs/2026-11-21-changzheng-adm.md)
- [agent-runs/](../_archive/docs/agent-runs/)

## 约定

1. 当前事实只写在主文档；历史进 `_archive/docs/`。
2. 测试数、行数标注口径。
3. 未验证的结论明确写“未验证”。

