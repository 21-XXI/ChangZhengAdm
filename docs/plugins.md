# 插件系统

## 清单

- 根 `plugins.json`：内置清单。
- `.harness/plugins.json`：工作区覆盖，按 id 合并；`config` 浅合并，入口相对 `.harness`，越界拒绝。
- 基础插件 `required: true`：`core`、`workflow`、`mcp`、`web`、`memory`，不可禁用。
- 用户插件：`agent-router`、`mode-ptc`、`mode-long-horizon`，可独立启停。

## 当前内置插件

| 插件 | 内容 |
|---|---|
| `core` | agents、llm、tools、shell、sandbox、environment、ask |
| `workflow` | modes 辅助、ptc、orchestrator |
| `mcp` | MCP 客户端/注册/匹配/推荐 |
| `web` | HTTP/SSE、UI、插件页、Agent 页 |
| `agent-router` | Codex / DSH / 自定义 CLI agent（用户插件，默认关闭） |
| `external-console` | 外部 CLI PTY 终端（用户插件，默认关闭；依赖 agent-router） |
| `mode-ptc` | PTC 模式 |
| `mode-long-horizon` | 长程模式 |
| `memory` | **原生**事件记忆库：Episode / Lesson / Capsule / 门控、自动候选、工具插件生成、灰度与自动回滚（[memory-rl.md](memory-rl.md)） |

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
- **插件是全信任代码**：入口以完整 Node 权限运行，可以读写任意文件、联网、起子进程，不受 scope / 审批 / 沙箱约束；只安装可信来源的插件。装好的生成式 tool-plugin 也一样，运行期没有额外隔离。

## 模式插件（mode）

模式插件就是注册 `ctx.modes.register({ id, label, badge, prompt, addsTools, ... })` 的普通插件（`mode-ptc` / `mode-long-horizon` 是内置示例；插件页也能直接创建 `kind: mode`）。

运行期行为：

- **可用性**：`standard` 永远可用；其余模式只有插件注册后才出现在 `--mode` / Web 模式列表里，禁用插件即消失。
- **label / prompt**：`src/kernel/mode-resolve.ts` 合并内建与插件模式；插件同 id 覆盖内建，`prompt` 作为 order=5 的提示词段注入稳定前缀。
- **addsTools**：模式声明的增量工具会并进该模式会话的工具表（`ptc` 由运行时特例构造，避免重复）。
- 插件改动需要**重启服务**才生效；`/api/modes` 的 catalog 直接来自注册结果。

## 记忆作为原生插件

`memory` 在根 `plugins.json` 里带 `required: true`，属于 harness 自带能力：不能禁用、不需要用户安装，配置由 composition root 注入（工作区、模型、沙箱）。

归档学习（Episode → Lesson / 候选生成）分两档：

- 规则抽取始终可用、**不消耗 token**；
- 模型提炼默认关闭，需要用户批准：Web 记忆页的「允许模型学习」，或 CLI `--memory-model-learning`，或 `.harness/plugins.json` 里 `memory` 的 `modelLearning: true`。
- `POST /api/gate/generate` 必须带 `confirmToken: true`，否则返回 409 `TOKEN_APPROVAL_REQUIRED`。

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

## 热重载 / 命令 / 配置

- `PluginHost.reload(id?)`：先 dispose 旧 handle，再按 `options.reload` 重新 import 入口（带 `?v=` 破坏模块缓存）；新实现 setup 失败会回退旧实例，状态标 failed。
- CLI `/reload [id]`、Web 插件页「热重载」、`POST /api/plugins/reload` 共用同一条路径。
- `ctx.commands.register({ id, description, run })`：CLI 输入 `/<id> [args]`，Web 插件页「插件命令」执行；命令 id 不要与内置 `/help`、`/reload` 等冲突。
- `manifest.configSchema`（极简 properties/required/type/enum）：Web 插件页「配置」按 JSON 编辑，校验后写 `.harness/plugins.json` 并热重载；schema 不完整时仍可保存但不校验。
