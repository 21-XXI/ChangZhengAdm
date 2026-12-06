# UI 文案入口

按你的选择：**不做运行时编辑器，直接改源码**。这份索引只负责告诉你每类提示文案在哪里。

> 查找文案：`rg "关键词" src/plugins/web desktop/app`；改完执行 `node --check` / 桌面构建即可。

## 对话页

| 文案 | 文件 / 函数 |
|---|---|
| 输入框 placeholder「欢迎回来，指挥员同志…」 | `src/plugins/web/app.js` — `renderComposer` / composer textarea |
| 发送、停止、模式/模型/工作区/权限/推理标签 | `src/plugins/web/app.js` — `renderComposer` |
| 空对话提示、开始新对话 | `src/plugins/web/app.js` — `heroNode` |
| 思考/工具/审批/询问卡片文字 | `src/plugins/web/app.js` — `thinkingNode`、`toolNode`、`renderApprovalPopup`、`renderQuestions` |
| 对话错误 / 状态 toast | `src/plugins/web/app.js` — `toast` 调用点与 `showError` |
| 顶栏模式/权限/上下文按钮 | `src/plugins/web/app.js` — `topbar` |

## 会话 / 任务 / 记忆

| 文案 | 文件 / 函数 |
|---|---|
| 会话搜索、置顶/重命名/删除、空会话 | `src/plugins/web/app.js` — `renderSidebar` / `renderList` |
| 任务图空状态、节点字段、角色提示 | `src/plugins/web/app.js` — `renderGraph` |
| 运行视图空状态、账本/基线说明 | `src/plugins/web/app.js` — `renderRuns` |
| 记忆页标题、汇总字段、Episode/Lesson 卡片 | `src/plugins/web/app.js` — `renderMemory`、`memoryCard`、`lessonCard` |
| 归档学习 token 提示、Capsule 预览 | `src/plugins/web/app.js` — `memoryLearningSection`、Capsule 区块 |
| 门控/灰度/成就提示 | `src/plugins/web/app.js` — `renderGateSection`、`gateCandidateCard` |

## 卡册

| 文案 | 文件 / 函数 |
|---|---|
| 卡册标题、空卡册、翻牌提示 | `src/plugins/web/app.js` — `renderCards`、`cardCollectionSection`、`renderCardReveal` |
| 卡面标题/寄语 | `src/plugins/memory/cards.ts` — `CARD_FACES` |
| 卡背名称 | `src/plugins/memory/cards.ts` — `CARD_BACKS` |

## Agent / 外部 CLI

| 文案 | 文件 / 函数 |
|---|---|
| Agent 配置页标题、模式 tab、字段标签 | `src/plugins/web/app.js` — `renderAgents`、`field` |
| 外部 Agent Tab（配置/控制台/PTY） | `src/plugins/web/app.js` — `renderAgents` 顶部 tabs |
| 外部 CLI 控制台标题、按钮、状态 | `src/plugins/web/app.js` — `externalConsoleSection` |
| PTY 标题、启动确认、联网/写工作区提示 | `src/plugins/web/app.js` — `ptySection`、`startPty` |
| 终端页标题/说明 | `src/plugins/web/app.js` — `renderTerminal` |

## 插件 / 设置

| 文案 | 文件 / 函数 |
|---|---|
| 插件页标题、开关状态、重启提示、空插件列表 | `src/plugins/web/app.js` — `renderPlugins`、`togglePlugin` |
| 创建插件 / 编辑入口 / 配置按钮 | `src/plugins/web/app.js` — `openPluginCreator`、`openPluginEditor`、`editPluginConfig` |
| 设置页标题、工作区/模型/更新/关于分组 | `src/plugins/web/app.js` — `renderAppSettings` |
| 应用模式（mini/标准/个人）文案 | `src/plugins/web/app.js` — `renderAppSettings` 的应用模式分组 |
| 工作区切换确认 | `src/plugins/web/app.js` — 工作区行「切换」按钮 |
| 供应商/连接测试/密钥提示 | `src/plugins/web/app.js` — `providersSection` |

## 桌面壳

| 文案 | 文件 |
|---|---|
| 启动页 / 错误页 / 关于 / 更新提示 | `desktop/app/main.js`、`desktop/app/splash.html`、`desktop/app/error.html` |
| 托盘菜单、原生菜单、快捷键 | `desktop/app/main.js` — `buildTray`、`buildMenu` |
| 窗口按钮、标题栏 | `desktop/app/preload.js`、`src/plugins/web/app.js` — `installTitlebar` |

## 服务端 / CLI

| 文案 | 文件 |
|---|---|
| harness 启动/错误/插件日志 | `src/cli/main.ts`、`src/kernel/logging.ts` |
| 插件加载/依赖/模式错误 | `src/kernel/plugin/host.ts`、`src/plugins/agent-router/*` |
| 审批/沙箱/权限错误 | `src/kernel/approvals.ts`、`src/kernel/sandbox/*` |
