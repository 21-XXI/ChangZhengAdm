# mini-harness（ChangZheng ADM）

一个本地编码 agent harness：**事件日志内核 + 可启停插件 + 任务图编排 + 可执行验收 + 账本**，带一个 DSH 风格的 Web UI / Windows 桌面壳。

## 当前状态

- **344 个测试全绿**
- 源码约 **25,136 行**（TS 19,274 + 前端 5,862）
- 测试约 **9,346 行**
- MIT License；CI 见 `.github/workflows/ci.yml`
- Node ≥ 24，原生 TS 类型擦除，无构建步骤、无 npm 运行依赖

## 跑起来

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$env:HARNESS_API_KEY='sk-...'
$env:HARNESS_BASE_URL='https://api.deepseek.com/v1'
$env:HARNESS_MODEL='deepseek-flash'

# Web UI
& $node src/cli/main.ts --serve --port 7799 --workspace .

# 三种模式
& $node src/cli/main.ts --mode standard     -p "看看这个项目"
& $node src/cli/main.ts --mode ptc          -p "扫一遍 src 里的 TODO"
& $node src/cli/main.ts --mode long-horizon -p "把默认 deny 补上"

# 离线
& $node src/cli/main.ts --mock -p "看看项目"

# 测试
& $node --test --test-isolation=none test/*.test.ts
```

> DeepSeek 端点当前接受 `deepseek-flash` / `deepseek-v4-pro`。旧配置里的 `deepseek`、`gpt-4o-mini + DeepSeek URL` 会自动归一成 `deepseek-flash`。

## 内核与插件

```text
src/kernel/               事件、会话、循环、工具协议、prompt、workspace、审批、设置、压缩、插件宿主
src/plugins/core/         agents / llm / tools / shell / sandbox / environment / ask
src/plugins/workflow/     modes / ptc / orchestrator
src/plugins/mcp/          MCP 客户端、注册、匹配、推荐
src/plugins/web/          HTTP/SSE、Web UI、插件页、Agent 页
src/plugins/agent-router/ Codex / DSH / 自定义 CLI agent
src/plugins/mode-ptc/     用户级 PTC 模式插件
src/plugins/mode-long-horizon/ 用户级长程模式插件
src/plugins/memory/       原生记忆插件（Episode/Lesson/Capsule/门控/灰度）
```

根 `plugins.json` 是内置清单；`.harness/plugins.json` 按 id 覆盖。原生插件（`core`、`workflow`、`mcp`、`web`、`memory`）带 `required: true`，不可禁用；其余插件可独立开关。模式插件注册后经 `mode-resolve` 合并：`label`、`prompt`、`addsTools` 都会在运行时生效。

## 配置

| 文件 | 作用 |
|---|---|
| `.harness/agents.json` | 标准 / PTC / 长程三份默认 Agent（模型、工具、边界、沙箱、后端、上下文与压缩） |
| `.harness/agent-backends.json` | Codex / DSH / 自定义 CLI agent 命令模板 |
| `.harness/plugins.json` | 用户插件与覆盖 |
| `.harness/session-prefs.json` | 会话置顶 / 重命名 |
| `.harness/approvals.json` | 审批白名单（总是允许的命令/路径） |
| `.harness/snapshots/` | 写前文件快照（可回滚） |
| `.harness/index.sqlite` | 派生索引：会话列表/搜索、Episode/Lesson 检索（可重建） |
| `.harness/pricing.json` | 模型定价（每百万 token 美元），用于成本核算与预算 |
| `.harness/providers.json` | 供应商/协议/baseUrl/密钥环境变量名（密钥不落盘） |
| `.harness/logs/harness.jsonl` | 结构化日志（按大小轮转，字段脱敏） |
| `.harness/locks/` | 工作区写锁（跨会话/并行节点串行化文件写入） |
| `.harness/memory/settings.json` | 归档学习是否允许消耗模型 token（默认关闭） |
| `.harness/instructions.md`（或根 `AGENTS.md`） | 项目约定，注入系统提示词的稳定段 |
| `.harness/sessions/` | 会话 JSONL（超过阈值自动切 `.seg-*` 分段） |
| `.harness/runs/` | 运行账本 |
| `.harness/memory/` | 记忆库：Episode 分段（90 天后归档）、Lesson、策略与门控、成就 |

`profiles.json`、`--profile`、角色配置已从代码里删除；旧命令行参数仍被忽略，旧模型名会自动迁移。

环境变量：`HARNESS_SESSION_SEGMENT_BYTES`（会话分段阈值，默认 8 MiB）、`HARNESS_MEMORY_RETENTION_DAYS`（Episode 保留天数，默认 90，0=不归档）、`HARNESS_SANDBOX_NETWORK=host`（共享宿主网络，shell 逐次审批）、`HARNESS_SANDBOX_READ_ROOTS`（额外只读根，按系统路径分隔符拆分）、`HARNESS_PRICE_INPUT_PER_M` / `HARNESS_PRICE_OUTPUT_PER_M`（没有 pricing.json 时的全局单价）、`HARNESS_LOG_LEVEL`（debug/info/warn/error）、`HARNESS_MAX_PARALLEL_NODES`（图节点并发度，默认 2）、`HARNESS_WEB_TOKEN`（固定 Web API 访问令牌；不设则每次启动随机生成并注入页面）。

本地安全边界：Web 服务只绑 `127.0.0.1`，并校验 `Host`（只接受 loopback，挡 DNS rebinding）与写请求的 `Origin`（挡跨站 CSRF），请求体默认上限 8 MiB。

- **shell 沙箱**：Linux bwrap 只挂系统目录 + 工作区，默认断网；macOS Seatbelt 只约束写与网络；Windows WSL 只提供 Linux 语义，读/写/网络都不完整。隔离不完整时 shell **每次审批**（白名单不生效）；没有后端时 `workspace-write` 在用户逐次批准后裸跑，`read-only` 直接拒绝。
- **插件全信任**：插件入口以完整 Node 权限运行（文件、网络、子进程），不受 scope / 审批 / 沙箱约束。只安装可信来源的插件。记忆生成的 tool-plugin 安装前需要人工批准，但运行期同样是全信任代码。
- **落盘脱敏**：session JSONL、Episode、Lesson 写入前替换常见凭据（API key、Bearer、私钥、JWT 等）；内存与 UI 仍保留原文，导出/分享脱敏后续再补。
- **写前快照**：`write` / `edit` / `apply_patch` 落盘前先写 `.harness/snapshots/<session>/`，可用 `GET /api/snapshots?session=…` 列出、`POST /api/snapshots/:id/restore` 回滚。

## UI

| 视图 | 路径 |
|---|---|
| 对话 | `/` |
| 任务图 | `/graph` |
| 运行视图 | `/runs` |
| Agent 配置 | `/editor` |
| 应用设置 | `/settings` |
| 插件 | `/plugins` |
| 记忆 | `/memory` |
| 卡册 | `/cards` |
| 终端 | `/terminal` |

- DSH 式命令面板 `Ctrl+K`
- 会话搜索 / 置顶 / 重命名 / 删除 / 分页
- 输入区两行：模式/模型/工作区/Agent；权限/推理
- 右侧统一上下文检查器：Agent、工具、MCP、插件状态
- 插件页：基础锁定、用户开关、创建插件、编辑入口、卸载、加载失败原因
- 记忆页：Episode/Lesson 浏览、归档按钮、门控与灰度、归档学习 token 开关（模型提炼需确认）
- 卡册：只从「应用 → 卡册」进入；卡册全局保留，跨工作区共享
- 记忆卡册：学习成功/归档按概率掉落「卡面 × 卡背」卡片，带翻牌动画与 agent 寄语；空对话主视觉连点 8 次是彩蛋
- 主界面「终端」：侧栏独立页，全高 xterm，外部 CLI/PTY，沿用壳主题
- Agent 页：三模式配置；外部 agent 写权限
- `GET /api/health`：uptime / 会话数 / 运行中数量；关服务会先中断运行中的 turn
- `GET /api/metrics`：进程内计数（会话、轮次、工具、错误、token）；日志带 `traceId`（session:turn）
- Web API 默认鉴权：页面注入 token；脚本用 `x-harness-token` / `Bearer` / `?token=`，可用 `HARNESS_WEB_TOKEN` 固定
- 设置页「文件快照」：列出 write/edit/apply_patch 的写前快照，对比写前/当前并一键恢复
- 插件页支持**热重载**（失败回退旧实例）、**插件命令**（CLI `/命令` 与 Web 运行）、**config schema** 表单（校验后持久化并热重载）
- 设置页可切换 **中文 / English**（localStorage 持久化，覆盖外壳/导航/设置/插件页固定文案）
- 设置页「供应商」：查看/编辑 `.harness/providers.json`、密钥环境变量状态、按供应商发 live 连接测试
- 外部 CLI agent：作为**用户插件默认关闭**；在插件页启用 `agent-router`（PTY 终端还需启用 `external-console`）并重启服务后可用；自动发现 Codex / Claude / OpenCode / Qwen / Doubao CLI，`agent-backends.json` 可覆盖，宿主网络与写工作区分别授权
- Agent 页「外部 CLI 终端（PTY）」：独立用户插件 `external-console`，可启停；xterm 渲染、每次启动确认、键盘输入/resize/停止；桌面构建会带上 node-pty 与 xterm；也可从主界面「终端」页进入
- 应用模式：mini-harness / 标准模式 / 个人模式；mini 只保留必选基础插件，标准启用全部插件，个人恢复用户保存的插件集
- 工作区切换只重启 harness 服务，应用窗口不退出；切换后默认打开终端页
- Agent 页「外部 CLI 控制台」：应用内启动/流式输出/停止，可选交互式 stdin 与最近运行历史，受 Web token 保护；壳的前置能力
- 记忆闭环：`POST /api/gate/trials/from-runs`（bench 对照 → trials → 一键评测）、`POST /api/memory/episodes/:id/feedback`（up/down 影响 Capsule 权重）、回滚自动卸载已安装工具插件
- `--resume-run <runId>`：从 `.harness/runs/<id>.json` 断点续跑，已通过/无需验收节点跳过，保留 artifact 与账本
- 任务图独立分支默认并行 2 个节点（`HARNESS_MAX_PARALLEL_NODES` 或 `maxParallelNodes` 可调；1=串行），汇聚节点等全部依赖
- 文件工具（write/edit/apply_patch）持工作区写锁，跨会话不会同时覆盖；锁陈旧（进程已死）自动接管

## 文档

- [docs/README.md](docs/README.md)：文档索引
- [docs/architecture.md](docs/architecture.md)：当前内核/插件/数据流
- [docs/plugins.md](docs/plugins.md)：插件系统与创建插件
- [docs/providers.md](docs/providers.md)：多供应商（OpenAI 兼容 / Anthropic / Gemini / 本地）接入
- [docs/agent-router.md](docs/agent-router.md)：Codex / DSH 外部 agent
- [docs/ui.md](docs/ui.md)：UI 结构与交互
- [docs/ui-copy.md](docs/ui-copy.md)：tips/提示文案的源码入口
- [docs/memory-rl.md](docs/memory-rl.md)：事件记忆库与 RL 门控（设计稿）
- [docs/development.md](docs/development.md)：测试、构建、维护
- [_archive/README.md](_archive/README.md)：历史资料归档

## 桌面端

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node desktop\tools\build.mjs --no-installer
```

MSI（per-user，WiX 7）：

```powershell
& $node desktop\tools\build.mjs --no-installer --msi
```

安装到 `%LOCALAPPDATA%\Programs\ChangZheng ADM`；数据仍在 `%APPDATA%\ChangZheng ADM`。

产物：`dist\ChangZheng ADM\ChangZheng ADM.exe`。桌面壳只负责启动本地 harness + 窗口/托盘/设置，不再传 `--profile`。

