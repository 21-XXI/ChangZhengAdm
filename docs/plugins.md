# 插件系统

## 清单

- 根 `plugins.json`：内置清单。
- `.harness/plugins.json`：工作区覆盖，按 id 合并；`config` 浅合并，入口相对 `.harness`，越界拒绝。
- 基础插件 `required: true`：`core`、`workflow`、`mcp`、`web`，不可禁用。
- 用户插件：`agent-router`、`mode-ptc`、`mode-long-horizon`，可独立启停。

## 当前内置插件

| 插件 | 内容 |
|---|---|
| `core` | agents、llm、tools、shell、sandbox、environment、ask |
| `workflow` | modes 辅助、ptc、orchestrator |
| `mcp` | MCP 客户端/注册/匹配/推荐 |
| `web` | HTTP/SSE、UI、插件页、Agent 页 |
| `agent-router` | Codex / DSH / 自定义 CLI agent |
| `mode-ptc` | PTC 模式 |
| `mode-long-horizon` | 长程模式 |
| `memory` | 事件记忆库：Episode / Lesson / Capsule / 门控、自动候选、工具插件生成、灰度与自动回滚（[memory-rl.md](memory-rl.md)） |

## 插件 API

插件入口导出：

```ts
export default {
  id: 'my-plugin',
  setup(ctx) {
    ctx.provide('my-plugin.ping', () => 'pong');
  },
};
```

可注册：工具、prompt section、模式、LLM、沙箱、命令、Web 路由、presets、事件。

约束：

- 不新增 session event type。
- 注册必须挂 effect；禁用/卸载自动撤销。
- 依赖通过 `requires` 声明；缺失/循环报错。
- 基础插件加载失败导致启动失败；用户插件失败只记录状态，harness 继续启动。

## 插件页

`/plugins`：

- 基础/工作模式分组
- 启用/禁用（基础锁定）
- 依赖提示
- 加载状态：`loaded` / `failed` / `disabled` / `unknown`
- 创建插件：service / tool / mode
- 编辑工作区插件入口
- 卸载工作区插件（删目录 + 清单条目；内置/基础插件拒绝）
- 错误原文

## 创建插件

`POST /api/plugins/create` 生成：

```text
.harness/plugins/<id>/index.ts
.harness/plugins/<id>/README.md
.harness/plugins.json 新条目
```

模板不依赖 harness 内部 import，避免桌面打包后路径失效。创建/编辑后重启生效。

## 维护

- 改子域实现：`src/plugins/core/<domain>/` 或 `src/plugins/workflow/<domain>/`。
- 新增子域：建 `<domain>/index.ts` 导出 `{ id, setup }`，加入 `core/index.ts` / `workflow/index.ts` 的 `parts`。
- 新增基础插件：根清单加 `required: true`。
- 新增用户插件：根清单不加 required，或写工作区清单。
