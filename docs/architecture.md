# 架构

## 分层

```text
src/cli/main.ts          composition root：读清单、装插件、建服务、起 REPL/Web
src/kernel/              原生内核：事件、会话、循环、工具协议、prompt、workspace、审批、设置、压缩、插件宿主
src/plugins/*            原生插件
desktop/                 Electron 壳（窗口、托盘、设置、启动 harness）
```

内核只依赖自身；插件通过 `PluginContext` 注册能力，不新增 session event type。

## 内核

| 模块 | 作用 |
|---|---|
| `events.ts` / `session.ts` / `store.ts` | 事件日志、会话、JSONL 追加 |
| `loop.ts` / `agent.ts` / `runner.ts` | 单轮循环、流式、工具调用 |
| `tools/` | 工具注册、pipeline、并发执行 |
| `prompt/sections.ts` | 稳定系统提示词 |
| `prompt/project.ts` | 项目约定（`AGENTS.md` / `.harness/instructions.md`）读取与截断 |
| `mode-resolve.ts` | 内建模式 + 插件注册模式的合并视图（label/prompt/addsTools） |
| `workspace.ts` / `scope.ts` / `path.ts` | DSH 式工作区与读写边界 |
| `approvals.ts` / `permissions.ts` / `settings.ts` | 审批、权限、会话设置 |
| `redact.ts` / `snapshots.ts` | 落盘脱敏、写前快照与回滚 |
| `indexdb.ts` | SQLite 派生索引（会话/Episode/Lesson 检索，可重建） |
| `pricing.ts` | 模型定价与成本折算（无价格时返回 null） |
| `logging.ts` / `metrics.ts` | 结构化 JSONL 日志与进程内计数 |
| `workspace-lock.ts` | 跨会话工作区写锁（陈旧锁接管） |
| `snapshots.ts` | 写前快照、diff 数据源与恢复 |
| `plugin/host.ts` | 插件生命周期、热重载与失败回退 |
| `plugin/schema.ts` | 插件配置 schema 校验 |
| `core/llm/providers.ts` | 供应商配置/解析（OpenAI 兼容、Anthropic、Gemini、本地） |
| `agent-router/console.ts` | 应用内外部 CLI 控制台（流式/停止/并发上限） |
| `web/i18n.js` | 中英界面文案与语言持久化 |
| `compact.ts` / `tokens.ts` | 上下文压力与压缩 |
| `plugin/` | manifest、context、host、loader |

## 模式

- `standard`：CLI 原生兜底，不需要模式插件。
- `ptc`：`mode-ptc` 注册；核心工具外多一个 `ptc`。
- `long-horizon`：`mode-long-horizon` 注册；系统 agent 规划，节点角色执行。

模式插件可独立禁用；全禁用时 standard 仍可运行。

## Agent 配置

`.harness/agents.json` 每个模式一份：

```json
{
  "standard": {
    "backend": "llm",
    "model": { "provider": "deepseek", "model": "deepseek-flash" },
    "tools": { "include": ["read", "shell"] },
    "scope": { "read": ["**"], "write": ["**"] },
    "sandbox": "workspace-write",
    "context": { "window": 64000 },
    "compaction": { "enabled": true, "thresholdRatio": 0.75, "retainRatio": 0.16 },
    "budget": { "maxSteps": 40, "maxTokens": 200000, "maxCostUsd": 1.5 }
  }
}
```
- `budget.maxTokens` / `maxCostUsd` 是会话累计闸门；超过后当前 turn 以 `error` 结束（消息含“预算超限”）。
- 成本需要 `.harness/pricing.json` 或 `HARNESS_PRICE_*`；没有价格时只算 token，不假装成本为 0。

- `backend`: `llm` / `codex` / `dsh` / 自定义 CLI
- `externalApproved`: 允许外部 agent 写工作区
- 旧 `deepseek` / `gpt-4o-mini + DeepSeek URL` 自动迁移成 `deepseek-flash`

## 任务图

`TaskNode.role` 是节点执行配置：

```ts
{ name, backend?, tools, scope, model?, sandbox?, notes?, mcpTools? }
```

- 计划器输出 role；非法则回退单节点。
- 旧图 `profile` 自动迁移成 `role.name`。
- 执行器按 role 覆盖模式 agent。
- 独立分支按依赖就绪并行（默认 2，`HARNESS_MAX_PARALLEL_NODES` 可调，1=串行）；写路径有工作区锁。
- 外部后端走 `agent-router`，验收失败带失败信息重试。

## 插件边界

- 根 `plugins.json` 内置；`.harness/plugins.json` 覆盖。
- 基础插件不可禁用；用户插件失败只记录状态。
- Web/CLI 通过 service 取能力；仍有少量直接 import 属于遗留。

## 数据

| 路径 | 内容 |
|---|---|
| `.harness/sessions/*.jsonl` | 会话事件（活动文件 + `.seg-*` 归档分段） |
| `.harness/agents.json` | 模式 agent |
| `.harness/agent-backends.json` | 外部 agent 命令 |
| `.harness/plugins.json` | 用户插件 |
| `.harness/session-prefs.json` | 置顶/重命名 |
| `.harness/approvals.json` | 审批白名单 |
| `.harness/snapshots/` | 写前文件快照（回滚用） |
| `.harness/index.sqlite` | 派生索引（JSONL 仍是真相，可重建） |
| `.harness/pricing.json` | 模型定价（成本与预算） |
| `.harness/logs/harness.jsonl` | 结构化日志（轮转 + 脱敏） |
| `.harness/locks/` | 工作区写锁 |
| `.harness/instructions.md` | 项目约定（可选；根 `AGENTS.md` 也读） |
| `.harness/runs/` | 运行账本 |
| `.harness/tasks/` | 任务图 |
| `.harness/memory/` | 事件记忆库：Episode（哈希链 + fsync，90 天后归档到 `archive/`）、Lesson、策略快照与门控、成就 |

