# 功能完整性审计

> 方法：按"承诺过的功能 → 代码里是否真的接上"逐项核对；用 grep 找死字段、未接线模块，而不是靠读 README。
> 版本：M42 · 230 个测试全绿 · 行数与测试数的口径见 [README.md](README.md)。

## 一句话结论

**核心链路是通的，但"测试全绿"仍然不等于"功能接上"**。M16 补完 P0/P1 之后，M20 又修掉五个 Web 真实缺陷——它们的共同点是：服务端契约对、前端脚本也能执行，但**事件没人监听、审批只有一个槽位、路径复用了另一个默认值**。这类问题只有"把真实事件派发给真前端 / 把两个请求一起压给服务端"才能抓到。

## 功能矩阵

| 领域 | 承诺 | 现状 | 缺口 |
|---|---|---|---|
| agent 循环 | turn/step、中断、插话、用量记账 | ✅ | 不设输入 token 闸门 |
| 事件日志 | 只追加、投影、撕裂修复、seq 校验 | ✅ | — |
| 压缩 | 阈值触发、replace 盖区间、不切工具配对 | ✅ | 只用 mock 摘要测过 |
| 审批 | 一次一授权、不缓存、无通道即拒 | ✅（M29 弹窗） | 弹窗一次一张、队列显示；无 per-tool 策略 |
| 沙箱 | `confine(argv)`、三后端 | ⚠ 部分 | Windows 只有 WSL(partial)；无 Docker；未真实执行过命令 |
| 内置工具 | read/write/edit/glob/grep/shell/todo | ✅ | shell 未真实执行（沙箱禁 spawn） |
| 搜索 | 上限、忽略目录、scope 过滤 | ✅ | — |
| 崩溃恢复 | 三类残骸、幂等 | ✅ | — |
| MCP | 握手/列工具/调工具/超时/断开 | ⚠ 部分 | 无 resources/prompts；无 list_changed；未拉真子进程 |
| profile | 模型、工具菜单、scope、预算 | ✅ | — |
| token 预算 | ~~`maxInputTokens` 硬闸门~~ | ❌ 已移除（M29） | 所有 agent 只配上下文窗口/压缩；用量照记账本 |
| 验收 | cmd/script/manual、尾部截断 | ✅ | 真实执行需要 spawn |
| `profile.acceptance` | 配置台可编辑 | ✅ | 节点没写验收时回落到 profile |
| `profile.compaction` | 配置台可编辑 | ✅ | 会传给 Agent |
| `profile.notes` | 配置台可编辑 | ✅（M16） | 进系统提示词的 `role-notes` 段 |
| 计划器 | brief→任务图、校验、节点上限 | ✅ | 有"值不值得拆"的闸门 |
| 执行器 | 串行、产物注入、验收回灌、预算 | ✅ | — |
| 工作模式 | 标准 / 长程任务 / PTC；会话属性 | ✅（M26） | 模式写进 header；切换=新会话 |
| 长程任务 | 默认系统 agent 对话 → `task_plan` → `task_run` → 报告 | ✅（M28） | 节点 shell 走用户审批（弹窗/y-N）；串行；不设 token 上限 |
| 默认角色 | 内建 implement / verify / review，无 profiles.json 也能跑 | ✅（M28） | 任务视图改动落节点 `role`，不写 `profiles.json` |
| PTC | `tools.*` 批量调用、结果/日志/调用清单 | ✅（M26） | vm 隔离不防蓄意逃逸；超时是宣告失败 |
| 工作区 | 显式目录、规范路径、稳定 id、会话归属 | ✅（M26） | 只有一个当前工作区，无切换器 |
| 对话可视化 | 工具卡点击缩放、长输出自动收起、右栏放大/复制 | ✅（M27） | 浏览器像素级渲染未验证 |
| 任务图可视化 | 角色工作流画布、依赖连线、产物标签、点击角色看数据流转 | ✅（M27） | 画布不支持拖拽排布（布局自动分层） |
| Harness 配置台 | 工具卡片可视化选择、上下文参数、系统提示词预览、角色增删 | ✅（M27） | 预览的是草稿，保存仍走 `validateProfiles` |
| MCP 自动启用 | 系统 agent 全量、角色按指令匹配、节点显式覆盖 | ✅（M31） | 只启用已连接服务；安装需写配置并重启 |
| MCP 推荐 | `suggest_mcp` 候选 + 配置片段，询问框讨论下载/更换/降级 | ✅（M31） | 只推荐不下载；没有在线市场 |
| MCP 可视化 | 配置台/角色面板的 MCP 工具卡与推荐卡 | ✅（M31） | 勾选写节点 `mcpTools`，不写 profile |
| 长程任务 UI | 输入框下模式/模型/工作区/权限/推理；轨迹行任务/角色入口；工具与思考默认收起 | ✅（M30） | 工作区切换仅桌面端（重启服务）；浏览器只读 |
| 用户对齐 | `ask_user` 询问框（选项/自定义/跳过），回答作为 tool result | ✅（M30） | 无通道时返回 `ASK_UNAVAILABLE`，模型改为说明假设 |
| 权限切换 | 只读 / 工作区可写 / 完全访问，当前会话生效 | ✅（M30） | 完全访问只自动批准，不扩大 profile 读写边界 |
| 推理强度 | 默认/低/中/高，写入 `session/settings`，按 `reasoning_effort` 传 | ✅（M30） | 不支持该字段的网关可能忽略；未做按模型能力裁剪 |
| 插件合并 | 4 基础（core/workflow/mcp/web）+ 2 模式，物理子目录 | ✅（M42） | 基础插件 `required`，插件页锁定；重启生效 |
| 插件开关 | `/api/plugins` 列表/开关 + `/plugins` 页面，写工作区覆盖 | ✅（M41） | 不热重载；开关后必须重启服务 |
| 用户级模式插件 | mode-ptc / mode-long-horizon 独立启停；standard 原生兜底 | ✅（M40，P5b） | 关闭全部模式插件后仍可 standard |
| 标准模式兜底 | 关闭 modes 插件后 `standard` 仍可运行 | ✅（M39，P5a） | PTC/长程仍合在 modes 插件；Web modes 未走宿主 |
| Web 插件 | `src/plugins/web`，CLI 从 `web.createServer` 取 | ✅（M38，P4a） | UI 仍是单宿主；slot 未拆 |
| 模式/编排插件 | modes/orchestrator/mcp/ptc/ask/environment 已迁入 `src/plugins/`，宿主加载 | ✅（M37，P3a） | CLI 只用 modes service；orchestrator/mcp 仍直接 import，P4 端口化 |
| 基础插件 | presets/llm/tools/sandbox/shell 已迁入 `src/plugins/`，CLI 用宿主服务 | ✅（M36，P2b） | `presets/profile` 仍引用 acceptance/ptc；P3 搬 |
| 插件宿主 | manifest、依赖排序、effect、卸载、工作区覆盖 | ✅（M34，P0） | 尚未接入 CLI；P1 已把 `core` 迁到 `kernel` |
| 原生内核 | `src/kernel`，不依赖 `config/modes` | ✅（M34，P1） | P2 起把工具/模式/模型迁成插件 |
| 默认角色 | 所有模式默认实现者（无 profile 用内建 implement） | ✅（M33） | 只在工具/边界层生效，不注入 role-notes |
| 默认系统 agent | role 为空、notes 为空；行为由模式提示词定义 | ✅（M33） | 长程角色是 `task_plan` 的产物，默认没有任务角色 |
| UI 主题 | 红黑品牌 token、主区常驻背景、暗红侧栏/顶栏 | ✅（M32） | 背景在主区，侧栏/右栏仍不透明 |
| 长任务 UI | 轨迹行状态/MCP 计数、画布 summary、角色卡 MCP/角色名 | ✅（M32） | 只展示已连接/已选的 MCP；安装仍需重启 |
| 快捷操作 | `Ctrl+K` 命令面板、`Ctrl+B`、`Ctrl+,`、`Esc` | ✅（M32） | 命令面板不做模糊拼音/全文搜索 |
| 账本 | 落盘、按 profile 聚合、基线对照 | ✅ | — |
| Web 对话 | 流式、Markdown、审批、会话列表 | ✅（M20 修） | 最终回答、工具卡顺序、并行审批 |
| Web 配置台 | 工具/边界/验收编辑、成本显示 | ✅（M20 修） | 读写分离；新 profile 对任务图即时生效 |
| Web 运行视图 | 节点卡片、账本、产物、基线 | ✅（M20 修） | 实时 SSE、节点实时文本 |
| 桌面端（Windows） | 启动页、caption 标题条、菜单、应用内设置、错误页、单实例、托盘、自解压安装包/卸载器、自动更新、exe 图标、启动器兼容回退 | ✅（M25） | 安装包未签名（SmartScreen 可能提示）；更新源需自托管；受限会话可能回退 --no-sandbox |
| 多模型路由 | 路由 + 回退链 | ❌ 未做 | 只有 `profile.model` 直连 |
| 外部 agent | Codex 等 | ❌ 未做 | 无 `AgentBackend`；需要 worktree + diff 门禁 |
| 并行 | 波次调度 | ❌ 只到决策层 | `schedule.ts` 未接线；缺隔离与合并 |

## 死代码 / 死配置

| 项 | 位置 | 状态 |
|---|---|---|
| `schedule.ts` | `src/orchestrator/schedule.ts`（80 行） | 仍未接线：`planWaves` / `hasWriteConflict` 只被测试引用。这是**有意保留的决策层**，等并行隔离策略落地才接 |
| ~~`profile.notes`~~ | — | M16 已消费（进 `role-notes` 段） |
| ~~`tools/exports.ts`~~ | — | M16 已进 `TOOL_IDS` / `buildTools` / `toolCatalog`，并有 `wiring.test.ts` 防漂移 |
| ~~server 重复注册 `renderers.js`~~ | `src/web/server.ts` | M20 删除（原来注册两次，第二次还丢了 `no-store`） |
| ~~`.table` / `.sysline`~~ | `src/web/ui.css` | M20 删除：没有任何 JS 引用 |
| ~~`/tokens` 占位按钮、未用的 `lastSeq`~~ | `src/web/app.js` | M20 换成真实的「会话信息」面板，删掉未用状态 |

## M20 修了什么（每条都有回归测试）

| # | 症状 | 真相 | 修法 | 测试 |
|---|---|---|---|---|
| 1 | 最终回答在轮次结束时凭空消失；工具卡永远排在所有消息之后 | 服务端一直广播 `assistant/message`，前端**没监听**（只当通用 `event`）；`status{running:false}` 把 `live` 清空。前端还把消息与工具分成两套结构 | 前端改成**一个节点流数组**：`assistant/message` 定稿即入列，`status` 只做最后 commit；工具卡按 `callId` 插在原位置 | `app.test.ts`「最终回答不会在收尾时消失…」 |
| 2 | 两个并行审批互相覆盖，先到的只能等超时 | 前端只有一个 `approval` 槽位，服务端却是 `Map<callId, Promise>`；`approval-expired` 不看 `callId` 就清空 | 前端改成 `approvals` 数组（按 `callId` 增删）；`decide` 失败（409）明确提示；服务端补「两个危险调用各批一次」的契约测试 | `app.test.ts`「并行审批…」+ `web.test.ts`「并行审批…」 |
| 3 | 存任务图可能把 `profiles.json` 覆盖；配置台保存后要重启才生效 | 一个 `profilePath(null)` 同时服务 profile 与任务图，默认值还是 `profiles.json`；写操作会落到 `profiles.example.json`；`knownProfiles` 在启动时冻结 | 拆成 `profileReadPath` / `profileWritePath` / `graphPath` 三个入口；示例文件只读；`knownProfiles` 支持传函数，CLI 的任务图与计划器每次从磁盘重读 profile | `web.test.ts`「不带 path 时落到 .harness/…」「读示例、写 profiles.json」「knownProfiles 支持传函数」 |
| 4 | 运行视图只有一次性的列表快照，跑完才会变 | 前端只连会话 SSE，从不连 `/api/runs/:id/stream` | 前端订阅 run SSE：`snapshot` → `run-event` 增量点亮节点 → `run-done`；**结束后主动断开**，避免 EventSource 对"只发快照就 end"的历史运行无限重连 | `app.test.ts`「运行视图：实时事件…」+ `web.test.ts`「SSE 推实时事件…」 |
| 5 | 901–1024px 侧栏打不开；坏 JSON 请求被吞成误导性 400；运行一个 profile 对不上的图 | 1024 档把侧栏列宽压成 0，抽屉样式却要 ≤900 才生效；`readJson` catch 后返回 `{}`；`startRun` 直接 `JSON.parse` 不校验 | 修正响应式断点；遮罩统一由 `#scrim.show` 控制；坏 JSON 返回 400 并保留原文；`startRun` 走 `validateTaskGraph` | `app.test.ts`「样式…保住 901–1024 的侧栏」+ `web.test.ts`「不合法的任务图不启动…」 |

## M26 加了什么（27 条测试：工作区 8 + 模式 6 + PTC 7 + 长程任务 6，含 Web 契约）

- **三种工作模式**：`standard`（单会话）、`long-horizon`（对齐 → 计划 → 多角色执行）、`ptc`（程序化批量工具）。
  模式是会话属性，写进 `SessionMeta.mode`；模式提示词一次性进系统提示词（稳定前缀）。
- **长程任务**：`alignGoal` 产出可验收契约（目标/非目标/完成判据/约束/假设/角色），`planGraph` 只从契约角色里派活；
  节点默认注入上游 artifact，收尾必须写"确认事实"，验收失败只回灌失败项；`mode/*` 事件与 `runs/*.json` 留审计。
- **PTC**：`node:vm` 上下文 + `tools.*` 绑定；六类失败（exception/timeout/abort/invalid-output/output-limit/protocol）；
  内部调用清单随结果返回；需要审批的工具不暴露给程序。
- **工作区**：`--workspace` / `HARNESS_WORKSPACE` 显式指定，realpath 规范化，`workspace.json` 记录稳定 id；
  会话 header 带 `workspaceId`，跨工作区续跑拒绝；文件/shell/沙箱根都钉在工作区。
- **Web**：`/api/modes`、`/api/workspace`、按模式建会话；侧栏新建时选模式（无 profile 时长程任务置灰）；
  顶栏模式徽章；长程任务的阶段进度以 `mode-event` 流进对话，刷新后从 `history.progress` 重放。

## M42 加了什么（1 条基础插件锁定测试）

- **基础插件不可禁用**：`PluginManifest.required`；宿主遇到 `required:true + enabled:false` 直接 `PLUGIN_REQUIRED`；
  API 返回 400，插件页开关禁用并显示「基础」。
- **合并**：14 个插件压成 6 个：`core`（presets/llm/tools/shell/sandbox/environment/ask）、
  `workflow`（modes/ptc/orchestrator）、`mcp`、`web`，以及用户插件 `mode-ptc`、`mode-long-horizon`。
- **物理结构**：`core/<domain>/`、`workflow/<domain>/`；入口只装配，子域可独立测试。
- **维护**：插件页显示入口路径；改子域实现后重启服务。

## M41 加了什么（2 条插件开关测试）

- **API**：`GET /api/plugins` 合并根清单与工作区覆盖；`POST /api/plugins/:id` 只写 `.harness/plugins.json`。
- **UI**：侧栏新增「插件」页，按基础/工作模式分组，显示依赖、内置/覆盖状态；开关写回，提示重启。
- **重启**：桌面端按钮调用 `window.adm.restart()`；浏览器提示手动重启。
- 根清单补齐 title/description，插件页不再是裸 id 列表。

## M40 加了什么（0 条新增测试，P5b 模式拆分）

- `mode-ptc` / `mode-long-horizon` 独立插件，分别注册一个模式；根清单 14 个插件。
- `modes` 降为 helper：只提供 label/parse/sections，不再注册任何模式；standard 由 CLI 原生兜底。
- CLI 可用模式 = native standard + `PluginHost.state.modes`；禁用两个 mode 插件后只有 standard。
- Web 新增 `modeRuntime`：`/api/modes`、建会话、context preview 都按可用模式过滤。
- 验证：禁用 mode-ptc/mode-long 后 CLI standard 可跑、ptc 报 `MODE_UNKNOWN`；Web `/api/modes` 只返回 standard。

## M39 加了什么（0 条新增测试，标准模式兜底）

- CLI 的 `Options.mode` 改为 string，`--mode` 不再在 parseArgs 阶段硬校验。
- 宿主加载后再查 `modes` service；service 缺失时用 `NATIVE_MODES`（standard only）。
- 验证：关闭 `modes` 插件后 `--mode standard` 可跑；`--mode long-horizon` 报 `MODE_UNKNOWN`。
- 仍不是最终 P5：PTC/长程还在同一个 modes 插件；Web `/api/modes` 直接读模块。

## M38 加了什么（0 条新增测试，P4a Web 迁移）

- `src/web` 整目录（server/app.js/ui.css/app.html/renderers.js）迁入 `src/plugins/web/`。
- 根清单新增 `web`，共 12 个插件；`web` 依赖 orchestrator/mcp。
- CLI `--serve` 改为 `web.createServer` service；探针首页与 `/assets/app.js` 正常。
- UI 资产路径随目录移动，测试读取路径同步更新。

## M37 加了什么（0 条新增测试，P3a 物理迁移）

- **模式/编排迁移**：`config/modes`、`config/acceptance`、`orchestrator/*`、`mcp/*`、`ptc/*`、
  `tools/orchestrate`、`tools/mcp-suggest`、`tools/ask`、`env/probe`、`modes/types` 全部进 `src/plugins/`。
- **根清单 11 个插件**：presets/shell/tools/sandbox/llm/environment/modes/ptc/ask/orchestrator/mcp。
- **CLI 模式服务**：label/parse/sections 从 `modes` service 取；禁用 modes 会在启动时 `PLUGIN_MISSING`/`MODE_UNKNOWN`。
- **剩余**：orchestrator/mcp 仍被 CLI/Web 直接 import；persona 未接；P4 做端口化与 Web 插件。

## M36 加了什么（0 条新增测试，P2b 物理迁移）

- **实现搬进插件**：`presets/{profile,defaults}`、`llm/{openai,mock}`、`tools/{files,search,todo,exports}`、
  `sandbox/{manager,backends,types}`、`shell/{shell,index}` 全部迁入 `src/plugins/`，`src/adapters`、`src/sandbox` 删除。
- **清单**：根 `plugins.json` 增加 `shell`，基础插件共 5 个。
- **剩余**：`presets/profile` 还 import `config/acceptance` 与 `tools/ptc`，P3 随 orchestrator/PTC 一起搬；
  persona 提示词段也留给 P3。

## M35 加了什么（1 条内置清单测试）

- **基础插件**：`presets / tools / sandbox / llm` 写进根 `plugins.json`，由宿主加载。
- **CLI 接入宿主**：默认工具的 build、模型适配器、沙箱创建都改为 `PluginHost.service()`；
  缺插件直接报 `PLUGIN_MISSING`，不再静默 fallback。
- **打包**：桌面构建把 `plugins.json` 复制到 `resources/harness/`，appRoot 从 `src/cli` 回溯到 harness 根。
- 仍是 P2a：实现还在 `config/tools/sandbox/adapters`，插件只是薄包装；P2b 再搬实现。

## M34 加了什么（8 条插件宿主测试）

- **P0 插件宿主**：`src/kernel/plugin` 提供 manifest、context、host、loader；依赖拓扑、循环/缺失依赖报错、
  effect 逆序撤销、注册冲突、setup 失败回滚都有测试。
- **清单**：根 `plugins.json` 内置，`.harness/plugins.json` 按 id 覆盖；`config` 浅合并，工作区入口不能越界。
- **P1 内核边界**：`src/core` → `src/kernel`；`WorkMode` 改为内核 `ModeId=string`，kernel 不再 import `config/modes`。
- 当前 root `plugins.json` 还是空清单；CLI 尚未切到宿主（P2 开始接）。

## M33 加了什么（0 条新增测试，更新默认角色语义）

- **默认角色 = 实现者**：没有 `--profile` 时，标准/PTC 的 base tools 不再是无边界全量工具，而是内建 `implement`
  的读写边界与工具菜单；长程节点缺省也回落到 implement。
- **默认 agent 不注入角色**：系统 agent 的 `role` / `notes` 清空，`ensureSystemPrompt` 不再传 `role-notes`；
  身份与编排行为由 identity + 模式提示词定义。
- **角色是编排产物**：默认没有任务角色；`task_plan` 之后才有节点，内建 implement/verify/review 只是模板。

## M32 加了什么（0 条新增测试，扩展既有 UI/背景断言）

- **背景图回归**：主区常驻低透明度背景，欢迎页加强；桌面走 `adm-asset://`，浏览器走 `/assets/background.png`。
- **红黑品牌**：基础 token 改成红黑（桌面主题继续覆盖），侧栏/顶栏渐变、活动导航红线、发送按钮红色渐变。
- **长任务工作台**：轨迹行加状态 badge 与 MCP 计数；任务视图加 summary 条；角色卡显示角色名/MCP 数。
- **交互**：`Ctrl+K` 命令面板（会话/视图/任务切换）、`Esc` 关闭右栏/弹层、快捷键提示。

## M31 加了什么（3 条 MCP 测试）

- **系统 agent 自动启用 MCP**：已连接服务的工具直接进系统 agent 的工具表；`toolCatalog` 同时带 MCP 元数据。
- **角色按需匹配**：`matchMcpTools` 用中英文能力词 + 服务/工具名匹配；节点 `mcpTools` / 角色 `role.mcpTools`
  可显式覆盖（空数组 = 不用）；`executeGraph` 通过 `mcpToolDefs` 注入选中的工具。
- **推荐与讨论**：`suggest_mcp` 返回浏览器/GitHub/数据库/抓取等候选与配置片段，不下载；提示词要求用
  `ask_user` 和用户讨论下载/更换/沿用降级/取消。
- **可视化**：配置台与角色面板显示 MCP 工具卡；角色面板可勾选启用，推荐服务以卡片列出。

## M30 加了什么（6 条测试）

- **对齐询问框**：新增 `ask_user` 工具（系统 agent 专用），Web 用 SSE `question` + `POST /question/:id`，
  终端用 readline；回答作为 tool result 回灌。提示词要求一次只问一个关键问题。
- **权限模式**：输入框下方「只读 / 工作区可写 / 完全访问」，`createPermissionHooks` 在审批外再包一层；
  只读拒绝 write/edit/shell，完全访问自动批准危险工具。
- **推理强度**：输入框下方默认/低/中/高，写入 `session/settings`；OpenAI 兼容适配器发 `reasoning_effort`，
  运行期 getter 让改动在下一轮生效，节点与计划器也跟随。
- **会话设置事件**：`session/settings` 只追加、不投影进模型历史，刷新/续跑后从 `history.settings` 重放。

## M29 加了什么（1 条审批集成测试）

- **审批按 DSH 弹窗**：前端从时间线内联卡改成页面中央弹窗，一次一张、队列 `1/N`、决定后下一张顶上；
  过期仍按 `callId` 移除。
- **长程节点 shell 走用户审批**：`task_run` 把发起会话的 `ui.hooks` 传给 `executeGraph`；
  Web 弹窗、终端 y/N，没有通道才拒绝。内建角色与默认系统 agent 默认带 `shell`。
- **所有 agent 不设 maxInputTokens**：删掉 `LoopDeps.budget` 与执行器的预算注入；账本仍按 usage 记录；
  上下文只由窗口 + 压缩阈值管理。示例 profile 里的 `maxInputTokens` 也清掉了。

## M28 加了什么（4 条测试）

- **长程任务改成对话**：删掉 `LongHorizonRunner`/`alignment.ts`；长程会话就是普通 Agent，
  默认系统 agent 通过 `task_plan`（计划器）与 `task_run`（执行器）编排角色，任务按会话存 `.harness/tasks/<会话>.json`。
- **默认不配角色**：`src/config/defaults.ts` 内建 implement/verify/review；没有 profiles.json 也能跑，
  用户 profile 按 id 覆盖；任务视图的修改落在节点 `role` 覆盖，不写全局 profile。
- **token 不设上下限**：`ExecuteDeps.enforceBudget=false`（task_run 固定），账本照记；节点步数上限 200 只防死循环。（M29 进一步移除了整个闸门，见上）
- **UI 对齐 DSH**：模式/模型/工作区移到输入框下面（模式与模型切换=新会话，桌面端工作区切换重启服务）；
  侧栏只留对话/运行记录；长程任务的角色/任务入口收进聊天轨迹行；工具与思考默认收起。

## M27 加了什么（5 条前端/契约测试）

- **对话**：工具卡头部显示工具字形、参数预览、耗时与状态；点标题展开/收起（`grid-template-rows` 过渡）；
  成功且超过 14 行 / 1600 字符默认收起，失败始终展开；「⤢ 放大」进右栏，可复制完整输出。
- **任务图**：角色按依赖深度分层绘制，`dependsOn` 画成带箭头的连线，边上标上游 artifact 字符数；
  卡片显示状态/账本/产物；点角色在右栏配置 harness（profile、工具画廊、上下文、验收）并查看上下游数据流转；
  「＋连线」点两个角色建立依赖，自连/重复/成环被拒。
- **配置台**：工具菜单改成按「文件/导航/执行/协作」分组的卡片（字形、token 单价、描述、开关）；
  上下文卡片可编辑窗口/压缩/预算/沙箱；`POST /api/context/preview` 用草稿 profile + 模式组装系统提示词并逐段估算；
  支持新增/移除角色。
- **任务图校验**：依赖不再要求"只能引用前面的节点"（画布允许从后往前连），改为两遍校验 + 环检测；
  保存时拒绝悬空依赖、自依赖与环，执行器仍会拓扑排序。

## 为什么 172 个测试之前没抓到这些

因为测试的层级不对：

1. `web.test.ts` 测的是**服务端契约**（SSE 有 `text`、审批能 allow/deny）。它不关心前端有没有监听 `assistant/message`。
2. `app.test.ts` 原来只测"脚本能执行、DOM 有内容"。一个永远不更新的页面同样能通过。
3. "路径"与"槽位"是**跨请求的状态**。单请求断言永远看不出"第二次请求写错了文件"或"两个请求共用一个变量"。

M20 补的正是这三层：

- 把真实 SSE 帧**派发**给前端，再读渲染出来的文本与顺序；
- 让两个危险调用在同一个 batch 里各要一次审批；
- 在**临时工作区**里验证"读示例文件、写真实文件"，以及"函数式 knownProfiles 立刻生效"。

## M21 加了什么（7 条装配测试）

- `desktop/`：Electron 主进程（起服务、窗口、菜单、IPC、错误页）、启动页/设置页/错误页、
  红色主题与侧栏品牌替换、零依赖 asar 打包器、构建/开发脚本、PNG→ICO。
- `test/desktop.test.ts`：入口存在、页面与 preload 契约、**ready 前建 userData**（崩溃回归）、
  主题注入方式、服务子进程参数、asar 往返读写、脚本语法与"输出目录必须在仓库内"的护栏。
- 打包产物：`dist/ChangZheng ADM/`（Electron + 自带 Node + harness 源码 + 资源），约 460 MB。

## M25 修了什么（1 条装配测试）

- 双击秒退：宿主 `ELECTRON_RUN_AS_NODE=1` → 关 RunAsNode fuse + 启动器清环境变量。
- Chromium 沙箱在受限会话里 `0x80000003` → 启动器 15 秒内崩溃则回退 `--no-sandbox` 重试。
- resedit 改图标后启动崩 → 换 electron 官方 rcedit。

## M24 加了什么（7 条测试：5 条更新器单测 + 2 条桌面装配测试）

- exe 图标与版本信息（M24 用 resedit，M25 已换 rcedit）在构建时写进 PE；安装包是自解压 Setup（csc + ZIP 载荷 + 尾部 trailer）。
- 托盘常驻：关窗收进托盘，托盘菜单可新建会话/设置/重启服务/检查更新/退出。
- 自动更新：latest.json → 版本比较 → 下载 → sha256/大小校验 → `Setup.exe /S /R` 静默覆盖并重启。

## M23 加了什么（1 条装配测试）

- 新对话主视觉：18px 点阵二值化后横向合并成 418 个 SVG 矩形，双色像素艺术字「革命尚未成功 / 同志仍需努力」；点击艺术字或左上角字标都开新对话。
- 空会话标题显示「新对话」/「新会话」，不再显示 session id。

## M22 加了什么（3 条装配测试）

- 按 DSH 的 Windows 布局重做 UI：40px caption 标题条、**会话/应用/编辑/设置** 菜单、自绘窗口按钮、侧栏顶部标题图字标、16px 内容圆角、0.5px 边框与毛玻璃菜单。
- 新增应用内设置页 `/settings`（工作区/模型/Agent/关于 + 分节锚点），保存后由主进程重启服务并重载。
- `test/app.test.ts` 新增 3 条：标题条与字标/窗口按钮、菜单动作（编辑走 preload、设置进页面并保存）、浏览器模式不渲染标题条。

## 还剩下的（按优先级）

**P1（半天到一天）**

- 会话内工具集在服务启动时固定：配置台改工具菜单后，**聊天会话**要重启才生效（任务图与计划器已经即时生效）。要热生效需要重建 runtime 与 adapter。
- 运行视图的"历史运行"只有快照，没有事件重放（账本够用，但看不到当时的节点文本）。
- 长程任务的节点默认拒绝 shell（自动运行没有审批通道）：实现者不能自己跑测试，只能靠 acceptance 脚本判定。要给编排接一个受限命令白名单或审批桥。

**P2（各 1–3 天）**

- 沙箱：Docker 后端（`docker run -v ws:/work --network none`）拿到 `enforcement: full`
- 多模型路由 + 回退链（`profile.model` 目前只有直连）
- 并行：先定隔离策略（worktree 或目录拷贝），再做合并与合并后验收
- MCP：resources / prompts / list_changed
- PTC：真正的进程级隔离与硬超时（现在是 `vm` 上下文 + "到点宣告失败"）

## 一条判断

现在这套东西**能跑通一个真实项目的"调查 → 修改 → 验收 → 记账"闭环**，但：
- 不适合小任务（编排开销压过收益，已实测）
- 没资格说"省 token"（缺完成判据下的对比）
- 前端只做到"结构、状态与关键布局有测试"，**浏览器里的像素级渲染仍未验证**

如果目标是"给自己用的可配置 harness"，P1 补完就够用了；如果要对外，P2 的沙箱和路由是硬门槛。
