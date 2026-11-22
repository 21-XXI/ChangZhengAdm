# 架构

> 对应 M26。数字来自 `src/` 与 `test/` 的实测行数（物理行数，含空行）；测试数来自 `node --test` 输出。口径见 [README.md](README.md)。

## 一句话

一个**事件日志驱动**的编码 agent：会话是只追加的事件流，模型历史每次从中投影；
harness 的每个部分（工具、边界、模型、验收）都是**数据**，由 profile 决定；
一个会话选一种**工作模式**（标准 / 长程任务 / PTC）决定"谁在跑循环"；
长任务用任务图编排，成败由**可执行验收**判定，成本记在**账本**里；
所有路径都钉在一个显式指定的**工作区**上。

## 分层

```
                    ┌──────────────────────────────┐
   Web (浏览器)      │ app.html + app.js + ui.css    │  三栏 AppFrame，四个视图
                    └──────────────┬───────────────┘
                                   │ HTTP / SSE
                    ┌──────────────┴───────────────┐
   Web server       │ server.ts                     │ 会话流、审批桥、任务图 CRUD、运行视图
                    └──┬──────────┬──────────┬──────┘
                       │          │          │
               ┌────────┴──┐  ┌────┴─────┐  ┌─┴─────────────┐
   编排           │ plan /    │  │ execute  │  │ bench /       │
                   │ tasks     │  │ / store  │  │ baseline      │
                   └────┬──────┘  └────┬─────┘  └───────────────┘
                        │              │
               ┌────────┴──────────────┴───────────────────────┐
   模式         │ modes/long-horizon（对齐→计划→执行）           │
               │ config/modes（三种模式的规格与稳定提示词）      │
               └────┬───────────────────┬───────────────────────┘
                    │                   │
               ┌────┴───────────────────┴───────────────────────┐
   内核         │ loop (turn/step) · agent (inbox) · compact     │
               │ tokens · repair · approvals · runner (接口)    │
               └────┬───────────────────┬───────────────────────┘
                    │                   │
        ┌──────────┴───────┐   ┌───────┴────────────┐
   能力  │ tools/ (registry │   │ llm/ (openai,     │
        │ pipeline executor│   │  mock)            │
        │ shell files      │   └───────────────────┘
        │ search todo      │   ┌───────────────────┐
        │ exports ptc)     │   │ ptc/ (vm 绑定运行时)│
        └──────────┬───────┘   └───────────────────┘
                   │           ┌───────────────────┐
                   │           │ sandbox/ (bwrap,  │
                   │           │ seatbelt, wsl)    │
                   │           └───────────────────┘
        ┌──────────┴───────────────────────────────┐
   底座  │ session (事件投影) · store (JSONL)       │
        │ workspace (记录/归属)                    │
        │ scope/glob/path (边界) · ids (错误码)    │
        └──────────────────────────────────────────┘
```

## 三条不变量

| 不变量 | 含义 | 违反时的症状 |
|---|---|---|
| **模型可见即已记录** | 任何进上下文的都必须先落事件，`deriveMessages()` 是纯投影 | 无法回放/续跑；压缩后历史漂移 |
| **探测给事实、配置给菜单、模型做判断** | harness 不替模型选工具，只决定"有哪些" | 环境一变就猜错工具，重试烧 token |
| **没有完成判据就没有"省不省"** | 验收能跑，成本对比才有意义 | 用"探索成本"冒充"完成成本"（本项目真实踩过） |

## 工作模式与工作区

模式决定"谁在跑循环"，是会话属性（`SessionMeta.mode`）：

| 模式 | 执行器 | 事件 |
|---|---|---|
| `standard` | `Agent` | 普通 turn/step；提示词不追加模式段 |
| `ptc` | `Agent` + `ptc` 工具 | 普通 turn/step；ptc 的结果里带内部调用清单 |
| `long-horizon` | `Agent`（默认系统 agent）+ `task_plan/task_run/task_status` | 普通 turn/step + 任务图/运行/进度（`mode/*`） |

长程任务一轮的时序：

```
user/message ─► 默认系统 agent（普通 turn/step，可多轮对话）
  ├─ ask_user(...)         → 询问框（SSE question → POST answer → tool result）
  ├─ suggest_mcp(...)      → 候选服务 + 配置片段（不下载）
  ├─ task_plan(brief)      → planGraph → .harness/tasks/<会话>.json + mode/graph
  ├─ task_run()            → executeGraph（无 token 闸门）
  │                          ├─ 每节点新 Session + 角色工具/边界 + 验收门
  │                          └─ mode/progress / mode/run + .harness/runs/<run>.json
  └─ assistant/message（总结：节点状态 + 账本 + 产物）
```

进度事件用 `mode/progress` 落盘、用 SSE `event` 推给前端；它**不投影进模型历史**
（不占上下文），刷新页面时由 `/api/sessions/:id/stream` 的 `history.progress` 重放。
没有 `profiles.json` 时使用 `src/config/defaults.ts` 的内建角色；节点级 `role` 覆盖只影响该节点。
节点执行复用**发起任务的会话**的 approval hooks：Web 上弹窗、终端里 y/N；没有通道才拒绝。
所有 agent 都不设 `maxInputTokens`，上下文只由窗口 + 压缩阈值管理。
权限模式（只读/工作区可写/完全访问）与推理强度是 `session/settings` 事件，运行时通过 getter 读取，
不重建 Agent；`createPermissionHooks` 在审批外再做一层只读/自动放行的闸门。

MCP 工具按需启用：系统 agent 直接拿到所有已连接 MCP 工具；节点执行时 `resolveNodeMcpTools`
用 brief/instruction 匹配，或用 `node.mcpTools` / `role.mcpTools` 显式覆盖；工具 schema 最终由
`executeGraph` 的 `mcpToolDefs` 注入。推荐服务（`suggestions.ts`）只给候选与配置片段，不自动安装。

工作区（`src/kernel/workspace.ts`）钉住所有路径：

```
--workspace / HARNESS_WORKSPACE
  └─ realpath 规范化（必须已存在且是目录）
       └─ Workspace{id, path, title, createdAt}  ← .harness/workspace.json
            ├─ SessionMeta.cwd / workspaceId    （续跑做归属校验）
            ├─ 文件工具 scope / shell cwd
            ├─ 沙箱 workspaceRoot
            └─ .harness/{sessions,runs,graphs}
```

## 一轮对话（时序）

```
Agent.send(text) → inbox(nextTurn)
  └─ runTurn
       turn/start
       └─ step 循环
            step/start（立即 flush，崩溃时能看出"发过请求"）
            deriveMessages() → LLM.stream()
            assistant/message（含 toolCalls）
            tool/call*（flush）→ executeBatch → tool/result*
            step/end
            有 tool_calls 或 nextStep 输入？→ 继续；否则 turn/end
```

## 一次编排

```
plan(brief)  ──闸门：短任务直接单节点，不调模型
   ↓ TaskGraph{nodes: [{id, profile, instruction, dependsOn, acceptance, context}]}
execute(graph)
   ↓ 拓扑排序（有环则拒）
   每个节点：新建 Session（profile 的 system prompt + tools + scope + 上下文窗口）
            → 跑一轮 → 记录 artifact（下游默认注入）
            → 跑 acceptance（失败则把失败项回灌同一会话重试）
            → 记账（input/output/steps/retries，节点级 + 运行级）
   ↓ Run 写盘 .harness/runs/<id>.json
```

## 目录地图

| 目录 | 职责 | 关键文件 |
|---|---|---|
| `src/kernel/` | 原生内核：事件、会话、循环、压缩、审批、权限、设置、工作区、插件宿主 | `loop.ts` `session.ts` `store.ts` `approvals.ts` `permissions.ts` `settings.ts` `workspace.ts` `plugin/` |
| `src/kernel/tools/` | 工具框架：注册、流水线、并发执行 | `registry.ts` `pipeline.ts` `executor.ts` |
| `src/tools/` | 工具实现 | `shell.ts` `files.ts` `search.ts` `todo.ts` `exports.ts` `ptc.ts` `ask.ts` `orchestrate.ts` |
| `src/ptc/` | PTC 运行时：vm 上下文、`tools.*` 绑定、结果/失败分类 | `runtime.ts` |
| `src/modes/` | 模式共享类型（进度事件） | `types.ts` |
| `src/adapters/llm/` | 模型适配（OpenAI 兼容 + mock） | `openai.ts` `mock.ts` |
| `src/sandbox/` | 进程隔离：`confine(argv)` 与三个后端 | `manager.ts` `backends.ts` |
| `src/mcp/` | MCP 客户端（stdio JSON-RPC）+ 按需匹配/推荐 | `client.ts` `registry.ts` `catalog.ts` `suggestions.ts` |
| `src/config/` | profile、模式、内建角色、验收、校验 | `profile.ts` `modes.ts` `defaults.ts` `acceptance.ts` |
| `src/env/` | 环境探测（事实，不 spawn） | `probe.ts` |
| `src/plugins/` | 原生插件：presets / tools / sandbox / llm，逐步迁入实现 | `presets/` `tools/` `sandbox/` `llm/` |
| `src/orchestrator/` | 计划、任务文件、执行、账本、基线、波次 | `plan.ts` `tasks.ts` `execute.ts` `store.ts` `baseline.ts` |
| `src/bench/` | 多任务采样 | `run.ts` |
| `src/plugins/web/` | HTTP/SSE、审批/询问桥、Web UI 宿主 | `server.ts` `app.js` `ui.css` `app.html` |
| `desktop/` | Windows 桌面壳（Electron）：启动页、设置页、错误页、主题、托盘、自动更新、安装器、打包 | `app/main.js` `app/updater.js` `installer/Launcher.cs` `tools/build.mjs` `tools/build-installer.mjs` |
| `src/cli/` | 入口：REPL / 无头 / serve / plan / run / bench | `main.ts` |

## 扩展点

| 想加什么 | 改哪里 | 注意 |
|---|---|---|
| 新工具 | `src/plugins/tools/x.ts` → `TOOL_IDS` → `buildTools` → `toolCatalog` | 三处都要改，`test/wiring.test.ts` 会拦漂移 |
| 新工作模式 | `src/plugins/modes/modes.ts`（规格 + 稳定提示词）→ `SessionMeta.mode` → CLI/Web 建会话 | 模式插件提供 label/parse/sections；P5 再拆用户插件 |
| 新模式下的工具增量 | `ModeSpec.addsTools` + 建会话时的 registry | PTC 就靠这个只给 PTC 模式加 `ptc` |
| 新模型适配器 | 实现 `LlmAdapter.stream()`（五种 chunk） | 内核零改动 |
| 新沙箱后端 | 实现 `SandboxBackend`（`available` + `confine`） | `enforcement` 必须如实上报 |
| 新上下文来源 | `ContextSource` 联合类型 + `composeInstruction` | 默认行为是注入上游 artifact |
| 新视图 | `app.js` 的 `VIEW_PATH`/`renderMain` | 侧栏列表按视图切换 |
| 新 SSE 事件 | `server.ts` 广播 + `app.js` 的 `connectSession`/`openRunStream` 分支 | 共用 `event` 通道的必须自己按 `type` 过滤；前端不监听就等于没发 |

## 运行期可变与不可变

配置台能在运行期改 `profiles` 文件，但**生效范围不同**，这一点必须说清楚：

| 东西 | 改了之后 | 为什么 |
|---|---|---|
| 任务图校验、计划器、`/api/runs` 执行 | **立即生效**（每次从磁盘重读） | CLI 传入的是 `knownProfiles: () => ids` 与 `profilesNow()` |
| 聊天会话的工具集 / 模型 / 边界 | **要重启** | `runtimeFactory` 在服务启动时固定了 adapter |
| 工作区 / 工作模式 | **要新建会话** | 两者都写进会话 header；续跑沿用原值（模式不一致直接拒绝） |

例外：如果启动时 `--profile` 指向的是 `*.example.json`，配置台会**改写到同目录的 `profiles.json`**（不覆盖示例），并返回 `restartRequired: true`——此时任务图也要重启才能看到新 profile。启动文件在工作区外时同理：配置台只读它，保存写到工作区内的 `profiles.json`。

## 明确不做（当前版本）

- 外部 agent（Codex 等）的接入：需要 worktree + diff 门禁，只有 seam 设计没有实现
- 并行执行：只有 `schedule.ts` 的波次决策层，未接线（缺隔离与合并）
- 多模型路由/回退：`profile.model` 只有直连
