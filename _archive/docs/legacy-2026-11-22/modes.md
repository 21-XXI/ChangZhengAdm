# 工作模式与工作区

> 对应 M26。三种工作模式（标准 / 长程任务 / PTC）是三种**执行结构**，不是三个提示词皮肤；
> 工作区是照 DSH 做的**显式、持久、可归属**的目录记录。
> 代码入口：`src/config/modes.ts`、`src/modes/long-horizon.ts`、`src/ptc/runtime.ts`、`src/core/workspace.ts`。

## 一、先看项目现状：它已经有什么

mini-harness 的骨架是**事件日志内核 + 可配置 profile + 任务图编排**，这三块各解决一个问题：

| 已有能力 | 位置 | 它解决什么 |
|---|---|---|
| 事件日志 / 投影 / 压缩 | `core/session.ts` `core/store.ts` | 会话可回放、可续跑、可审计；模型可见面永远先落盘 |
| 单会话循环 | `core/loop.ts` `core/agent.ts` | 一轮 = 若干 step；工具调用按批执行、按调用顺序回收 |
| profile（部署清单） | `config/profile.ts` | 每个角色一份工具菜单、读写边界、模型、预算、验收 |
| 任务图 + 串行执行 | `orchestrator/plan.ts` `execute.ts` | brief → 节点（profile + 指令 + 依赖 + 验收）→ 逐节点执行、失败回灌 |
| 可执行验收 + 账本 | `config/acceptance.ts` `orchestrator/store.ts` | 完成由脚本判定，成本按节点记账 |
| Web AppFrame | `web/server.ts` `web/app.js` | 对话 / 任务图 / 运行 / 配置台 / 设置五个视图 |

缺的不是"再做一个功能"，而是**把已有的能力组织成用户能选的三种工作方式**：

1. 小任务不该被拖进编排（已经实测贵 3.6–40 倍）；
2. 长任务需要"先对齐、再拆、再协作"，而不是让一个模型边想边改；
3. 大范围取数需要**一次写程序、批量调工具**，而不是几十次串行工具调用。

## 二、参照 DSH 的三条做法

| DSH 的做法 | 本文的落地 |
|---|---|
| **模式是会话属性**（Standard / Creator 是 agent 模式，不是安装布局） | `SessionMeta.mode` 写进会话 header；续跑沿用，换模式 = 新会话 |
| **工作区是目录的持久记录**（稳定 id + 规范路径 + 标题；会话按 header cwd 归属；沙箱根钉在工作区） | `core/workspace.ts`：`--workspace` 显式指定，realpath 规范化，记录落 `.harness/workspace.json`，会话 header 带 `workspaceId`，续跑做归属校验 |
| **PTC 是可选能力，不属于 agent 循环主干** | `ptc` 是普通工具（`src/tools/ptc.ts`），只在 PTC 模式加进菜单；运行时 `src/ptc/runtime.ts` 独立成层 |
| **长程任务靠默认系统 agent + 子 agent 协作 + 门禁**（对话 → task_plan → 派活 → 验收 → 账本） | 系统 agent 对话对齐 → `task_plan`（内建角色）→ `task_run`（每节点新会话 + 验收门）→ 账本/报告 |
| **模式提示词是稳定前缀** | 模式段落一次性写进系统提示词；进度事件不进模型历史 |

与 DSH 的差异（写下来，避免以后误以为漏了）：

- DSH 的工作区注册表在用户 profile 存储里，能列多个工作区；这里只有**当前工作区的一份记录**（`.harness/workspace.json`），因为会话与账本本来就按工作区落盘。
- DSH 的 PTC 运行在带沙箱的 Node 提供方里；这里的 PTC 跑在 `node:vm` 上下文里，**防误用不防蓄意逃逸**（见第五节）。
- DSH 的编排有 goal/plan/subagent/workflow 多个原语；这里用**一个确定性的三段流程**（对齐 → 计划 → 执行）把它压到最小可验证的形态。

## 三、三种工作模式

### 1) 标准模式 `standard`

- **结构**：单会话 Agent 循环。一句话就是这一轮的全部目标。
- **工具**：profile 的菜单，不多不少。
- **提示词**：不追加任何模式段落（保持原前缀不变，避免缓存失效）。
- **适合**：问答、小改动、探索；目标一句话能说清。
- **不适合**：需要多角色、需要验收门、需要事后续跑的任务。

### 2) 长程任务 `long-horizon`

- **结构**：**对话就是编排器**。每个长程对话都有一个内建的默认系统 agent（`system`），它沿用普通 Agent 循环：

```
用户：目标 / 约束 / “运行”
  └─ 系统 agent（默认工具 read/glob/grep/todo + task_plan/task_run/task_status）
       ├─ 对话对齐：问清目标、边界、完成判据
       ├─ task_plan：调计划器产出角色 + 依赖 + 验收
       │    └─ .harness/tasks/<会话 id>.json（会话级任务文件）
       ├─ task_run：executeGraph 执行；节点各自新会话、逐节点过验收
       │    └─ mode/progress、mode/run 事件 + .harness/runs/<run>.json
       └─ 最终回答：节点状态 + 账本 + 产物路径
```

- **默认角色是实现者**：标准 / PTC / 长程任务的节点在没有显式 profile 时都使用内建 `implement` 的工具与边界。
  默认 agent **不注入 role-notes**，行为由系统提示词（模式段 + identity）定义；需要改就改提示词，不再靠 profile 的角色说明。
- **长程角色是编排产物**：默认没有任务角色；只有系统 agent 调 `task_plan` 时才产生节点与角色。
  内建 `implement / verify / review` 是编排时可选的模板，不是预先创建好的角色实例；节点 `role` 覆盖只影响该节点。
- **对话式对齐**：系统 agent 用 `ask_user` 询问框对齐——一次只问一个关键问题，有选项就给可点选项；
  回答作为 tool result 回到对话，再进入 `task_plan`。没有提问通道时明确说明假设，不假装问过。
- **权限与推理**：输入框下方可切「只读 / 工作区可写 / 完全访问」和推理强度（默认/低/中/高），
  当前会话立即生效并写入 `session/settings` 事件；刷新、续跑后保持。
- **智能体协作**：节点 = 角色 agent；下游默认注入上游 artifact（"已确认事实"）；每个节点收尾要求写"确认的事实"；
  验收门在节点级（未设验收 = `unverified`）；失败只把失败项回灌**同一个**会话，不重跑整节点。
- **不设 token 上下限**：所有 agent 都不再读 `maxInputTokens`；只配置上下文窗口与压缩阈值。
  账本照记（input/output/steps/retries），节点步数上限 200 只防死循环。
- **shell 审批**：内建角色与默认系统 agent 默认带 `shell`；节点里的 shell 走会话审批——
  Web 是 DSH 式弹窗（允许一次 / 拒绝），终端是 y/N；没有审批通道时才拒绝。
- **MCP**：已连接的服务对系统 agent 自动启用；角色执行时按节点指令匹配 MCP 工具，
  也可在任务视图里显式勾选（空数组 = 显式不用）。缺能力时先调 `suggest_mcp` 拿候选，再用 `ask_user`
  讨论下载/更换、沿用降级、缩小范围或取消，不擅自安装。
- **事件**：`mode/graph`（任务图快照）、`mode/run`（运行记录）、`mode/progress`（节点进度，**不投影进模型历史**）；
  chat 轨迹行读 `.harness/tasks/<会话>.json` 显示角色数与状态。
- **节点会话**：header 里标 `internal: true` + `parentSessionId`（编排会话）。可审计、可 `--resume`，但不进 Web 侧栏。
- **产物**：`.harness/tasks/<会话>.json`（任务/角色配置）、`.harness/runs/<run-id>.json`（账本 + 任务图快照）、`mode/*` 事件。
- **要求**：无。`--profile` 可选：用户 profile 按 id 覆盖内建角色，其余内建角色仍然可用。

### 3) PTC 批量工具 `ptc`

- **结构**：单会话 Agent 循环 + 一个 `ptc` 工具。模型写一段 JS 程序，在一次工具调用里批量执行工具。
- **程序形态**：函数体（允许顶层 `await` / `return`），只能访问 `tools.*`、`console.*` 与标准内建；**没有** `process` / `require` / `eval` / 定时器。
- **结果**：`return` 的值必须是无损 JSON（有大小上限）；`console.log` 作为日志带回；工具调用清单（名字、参数预览、成败、耗时）一并返回。
- **限制**：单次最多 64 次工具调用；默认 30s、上限 120s；超限显式失败（`PTC_TIMEOUT` / `PTC_PROTOCOL` / `PTC_OUTPUT_LIMIT` / `PTC_INVALID_OUTPUT`），不静默截断。超时只表示"不再等这个程序"：已经在途的工具调用无法撤回，结果里如实标 `timeout`。
- **审批**：需要人工批准的工具（shell）**不进程序**；程序里没有人在旁边点"允许"。
- **适合**：扫几十个文件、按清单逐个读、需要循环取数的调查。
- **不适合**：单次调用（直接调更便宜）、改源码（写操作应在会话里逐个可见，不要在程序里批量改）。

## 四、工作区（照 DSH 的方式指定）

```powershell
# 显式指定工作区（必须是已存在的目录）
node src/cli/main.ts --workspace D:\work\my-project

# 等价的环境变量写法
$env:HARNESS_WORKSPACE = 'D:\work\my-project'
node src/cli/main.ts

# --cwd 是旧别名，等价于 --workspace
```

启动时会打印：

```
工作区：my-project · ws_e8a56beb4677 · D:\work\my-project
模式：标准模式（standard）
```

规则：

| 规则 | 为什么 |
|---|---|
| 目录必须存在且是目录；`realpath` 规范化 | 不猜路径；尾斜杠 / `..` / 符号链接不会变成第二个工作区 |
| 稳定 id + 标题 + 创建时间，落 `.harness/workspace.json` | 会话、账本、界面徽章都有一个可引用的身份，而不是一串路径 |
| `SessionMeta.workspaceId` + `cwd` | 续跑时做归属校验：跨工作区续跑直接拒绝（`WORKSPACE_MISMATCH`） |
| 文件工具、shell cwd、沙箱 `workspaceRoot` 全部钉在工作区 | 边界只有一份定义；不再各自读 `process.cwd()` |
| 记录写不进去（只读工作区）不阻断启动 | 返回 `persisted:false`，id 由路径派生，行为可复现 |
| 老会话（header 没有 `workspaceId`）按 cwd 是否在工作区内判断 | 迁移成本为零，同时不让旧会话越界 |

Web 界面：模式 / 模型 / 工作区在**输入框下面**切换（模式与模型切换会新建会话；桌面端工作区切换会重启服务）；
侧栏只留对话与运行记录；长程任务的角色/任务入口在聊天上方的**轨迹行**，点「任务视图 / 角色配置」进入工作流。

HTTP 契约（给界面与外部调用）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/modes` | 模式清单、默认模式、内建+用户角色 id、可选模型 |
| GET | `/api/tool-catalog` | 内置工具 + 已连接 MCP 工具 + 推荐 MCP 服务（配置卡片用） |
| GET | `/api/roles` | 内建角色 + 用户 profile（任务视图的角色配置从这份清单起步） |
| GET | `/api/workspace` | 当前工作区记录（id / path / title / persisted）与会话数 |
| POST | `/api/sessions` | 建会话；body `{ mode, model? }`，非法模式返回 400；模型写进会话 header |
| POST | `/api/sessions/:id/settings` | 切权限模式 / 推理强度；写 `session/settings` 事件并广播 `settings` |
| POST | `/api/sessions/:id/question/:qid` | 回答 `ask_user` 询问框；body `{answer?, selected?, skipped?}` |
| GET/PUT | `/api/sessions/:id/task` | 读/写会话级任务文件（`TaskRecord`，含角色覆盖）；没有时 PUT 会创建 |
| POST | `/api/context/preview` | 用草稿 profile + 模式组装系统提示词，返回逐段字符/token 与全文（不写盘） |
| GET | `/api/sessions/:id/stream` | SSE；`history` 帧带 `mode/model` 与 `progress[]`（长程进度重放） |

## 五、shell 方言：WSL 还是 pwsh

`shell` 工具的方言由**沙箱世界**决定，不是独立开关：

| 场景 | 工具 | 实际执行 |
|---|---|---|
| WSL 可用 + `workspace-write` / `read-only` | `shell`（auto）或 `bash` | `wsl.exe -- bash -lc …`（WSL 里的 Linux） |
| 没有 WSL（或显式 `danger-full-access`） | `shell`（auto） | Windows 宿主 `pwsh` |
| 显式 `pwsh` | `pwsh` | `pwsh -NoProfile …`；若 WSL 沙箱生效，会被包成 `wsl.exe -- pwsh`（需要发行版里装了 pwsh） |
| 显式 `bash` | `bash` | WSL 或宿主 bash |

切换方式：

- **切到 WSL bash**：保持 `--sandbox workspace-write`（WSL 已安装就会自动选 `wsl`），profile 的 tools 用 `shell` 或 `bash`；
  需要指定发行版时设 `HARNESS_WSL_DISTRO=Ubuntu`。
- **切到宿主 pwsh**：用 `--sandbox danger-full-access`（直通宿主、无隔离，但命令仍走审批），tools 用 `shell` 或 `pwsh`。
  这时 `shell` 不再被包进 `wsl.exe`。
- **在 WSL 里用 pwsh**：保持 `workspace-write`，tools 用 `pwsh`，并在发行版里安装 PowerShell 7。
- 一个 profile 只暴露一个 shell 变体；配置台的执行组现在按三选一处理。

`--sandbox` 选的是模式，不是后端；Windows 上只要 `wsl.exe` 存在，`workspace-write` 就会优先用 WSL。

## 六、边界与未做

| 项 | 现状 | 说明 |
|---|---|---|
| PTC 隔离 | `node:vm` 上下文 | 防误用（拿不到宿主全局），不防蓄意逃逸；OS 级隔离仍取决于沙箱后端（Windows 只有 WSL partial） |
| PTC 超时 | 到点宣告失败并中止后续工具调用 | 底层 VM 没有硬终止；结果里如实写 `kind:'timeout'`，不假装程序停了 |
| 长程任务 shell | 默认带 `shell`，执行走会话审批 | Web 弹窗（允许一次/拒绝）、终端 y/N；没有审批通道才拒绝。验证可以靠脚本，也可以由用户批准命令 |
| 长程任务 token | **不设上下限** | 所有 agent 都不读 `maxInputTokens`，只按上下文窗口压缩；账本照记 |
| 长程任务重试 | 每节点默认 1 次（`maxRetries: 1`） | 与 `--run` 的手动运行一致；重试只回灌失败项 |
| 并行 | 仍未接线 | `schedule.ts` 仍只是决策层；长程任务是串行的 |
| 会话内工具集 | 会话创建时固定 | 配置台改 profile 后，聊天会话要重启才生效（任务图与计划器已即时生效） |
| 角色配置 | 默认没有任务角色 | 默认角色是实现者；长程节点由系统 agent 编排产生，内建角色只是模板 |
| 权限模式 | 只读 / 工作区可写 / 完全访问 | 输入框下方切换，当前会话生效；“完全访问”自动批准危险工具，但不扩大 profile 的读写边界 |
| 推理强度 | 默认 / 低 / 中 / 高 | 输入框下方切换；以 `reasoning_effort` 传给 OpenAI 兼容接口，不支持的网关可能忽略 |
| 对齐询问 | `ask_user` 询问框 | 一次只问一个；无提问通道时返回 `ASK_UNAVAILABLE`，模型改为说明假设 |
| MCP 自动启用 | 系统 agent 全量、角色按指令匹配、节点可显式覆盖 | 只启用已连接的服务；安装需写 `.harness/mcp.json` 并重启 |
| MCP 推荐 | `suggest_mcp` 给候选与配置片段 | 只推荐不下载；由 `ask_user` 让用户选下载/更换/降级/取消 |
| 工作区切换 | 桌面端可用（重启服务）；浏览器只读 | 浏览器里没有安全的切换通道，继续用 `--workspace` 启动 |

## 七、怎么验证

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node --test --test-isolation=none test/workspace.test.ts test/modes.test.ts test/ptc.test.ts test/long-horizon.test.ts

# 离线把三种模式都跑一遍（mock 模型）
& $node src/cli/main.ts --mock --workspace . --profile profiles.example.json --mode standard -p "读一下 package.json"
& $node src/cli/main.ts --mock --workspace . --mode ptc -p "看看项目结构"
& $node src/cli/main.ts --mock --workspace . --mode long-horizon -p "补一个默认 deny"   # mock 不会自己调 task_plan；用在线模型看完整对话式编排
```

测试覆盖的断言（都对应真实漂移）：

- 工作区：同一目录不同拼写同一个 id；记录坏了能降级；跨工作区续跑拒绝；`workspaceId`/`mode` 落盘往返。
- 模式：清单与 catalog 一致；模式提示词真的进系统提示词且是稳定前缀；HTTP 层按模式建会话。
- PTC：程序拿不到 `process`/`require`/`eval`；六类失败各自可辨；内部调用有清单；审批工具不暴露。
- 长程任务：默认系统 agent 通过 task_plan/task_run 编排；内建角色无需 profile；任务文件按会话落盘；节点 `role` 覆盖生效；
  没有 token 闸门、账本照记；节点审批走会话 hooks；进度事件与运行记录可查。
