# Agent Router（外部 agent 壳）

> **默认关闭**：`agent-router` 是用户插件，根 `plugins.json` 里 `enabled: false`。在「插件」页启用后重启服务才加载；`external-console`（PTY）同样默认关闭，且依赖 `agent-router`。

`agent-router` 把 Codex / DSH / 自定义 CLI agent 接到两种位置：

1. **标准 / PTC 会话**：整段会话交给外部 agent，harness 只做 UI、历史、审批、账本。
2. **长程节点**：`node.role.backend` 指定外部 agent，harness 保留计划、验收、账本。

## 配置

复制 `agent-backends.example.json` 到 `.harness/agent-backends.json`：

```json
{
  "version": 1,
  "backends": {
    "codex": {
      "command": "codex",
      "args": ["exec", "--json", "--skip-git-repo-check", "--cd", "{cwd}", "--sandbox", "{sandbox}", "{prompt}"],
      "output": "codex-jsonl",
      "network": "host",
      "timeoutMs": 1200000
    },
    "claude": {
      "command": "claude",
      "args": ["-p", "{prompt}", "--output-format", "stream-json", "--verbose"],
      "output": "claude-jsonl",
      "network": "host"
    },
    "opencode": {
      "command": "opencode",
      "args": ["run", "{prompt}"],
      "network": "host"
    },
    "qwen": {
      "command": "qwen",
      "args": ["--prompt", "{prompt}", "--output-format", "text"],
      "network": "host"
    },
    "doubao": {
      "command": "doubao",
      "args": ["-C", "{cwd}", "-p", "{prompt}", "--output-format", "text"],
      "network": "host"
    }
  }
}
```

占位符：`{prompt}`、`{cwd}`、`{sandbox}`。

**PATH 自动发现**：没有配置文件时，会检查 PATH 中是否存在 `codex` / `claude` / `opencode` / `qwen` / `doubao`（含 `qwen-code`、`doubao-cli` 别名）；存在就自动可用。文件里的同名条目按字段覆盖内置模板（`command` 可写绝对路径）。

内置命令：

- `opencode run "{prompt}"`
- `qwen --prompt "{prompt}" --output-format stream-json`（thinking 解析后显示为壳里的思考卡）
- `doubao -C "{cwd}" -p "{prompt}" --output-format stream-json`（文本增量 + thinking/工具过程）

## 使用

- Agent 页：执行后端选 `codex` / `dsh`。
- 任务图角色编辑：执行后端选外部 agent。
- 写工作区需要勾选「外部 agent 写工作区」；否则 CLI 走审批，Web 直接拒绝。

## 应用内控制台（壳的前置能力）

Agent 页底部「外部 CLI 控制台」可以直接运行选中的 CLI：

- 选择 backend（PATH 自动发现 + 配置覆盖）；
- 输入任务，勾选是否允许联网/写工作区，启动后实时回显 stdout；
- 可选「交互式 stdin」：运行中向 CLI 写一行输入、发送 EOF；输出做基础 ANSI 清洗，超过 1,000,000 字符截断保留尾部；
- 可随时停止；状态为 `running / done / error / stopped`，错误与退出码可见；
- 同一时刻最多 2 个控制台任务（`ExternalConsole` 默认并发），历史保留最近 20 条，可在「最近运行」查看。

API（都需要 Web 访问令牌）：

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/external/console` | `{backend,prompt,allowNetwork,allowWrite,interactive}` → `{run}` |
| GET | `/api/external/console` | 最近运行列表 |
| GET | `/api/external/console/:id` | 当前快照 |
| GET | `/api/external/console/:id/stream` | SSE：`snapshot` / `text` / `status` |
| POST | `/api/external/console/:id/input` | `{text}` 写入交互式 stdin |
| POST | `/api/external/console/:id/close-input` | 发送 EOF/关闭 stdin |
| POST | `/api/external/console/:id/stop` | 停止 |

注意：Web 没有逐次弹窗通道，联网/写工作区由启动前勾选授权；交互式 CLI 仍逐次审批。当前不是 PTY，依赖 TTY 的完整终端交互仍有限制。

## PTY 终端（external-console 用户插件）

- 独立插件 `external-console`，依赖 `agent-router`，**非基础插件，默认关闭，可在插件页启停**（需先启用 agent-router）。
- 依赖 `node-pty`（已加入运行时依赖）；加载失败只让该插件失败，主程序继续。
- Agent 页「外部 CLI 终端（PTY）」：每次启动弹确认；可选联网/写工作区；输出 ANSI 清洗后实时显示；可输入、停止。
- API（均需 Web token）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/external/pty` | 最近 PTY 列表 |
| POST | `/api/external/pty` | `{backend,prompt,allowNetwork,allowWrite,confirm:true,cols,rows}` |
| GET | `/api/external/pty/:id` | 快照 |
| GET | `/api/external/pty/:id/stream` | SSE `snapshot/data/status` |
| POST | `/api/external/pty/:id/input` | `{data}` |
| POST | `/api/external/pty/:id/resize` | `{cols,rows}` |
| POST | `/api/external/pty/:id/stop` | 终止 |

- Windows 优先；桌面构建会把 `node-pty`/`node-addon-api`、`@xterm/xterm`、`@xterm/addon-fit` 一并复制到 `resources/harness/node_modules`。
- 终端使用 **xterm.js** 渲染原始 ANSI（保留现有壳主题/透明背景），支持键盘输入、复制粘贴、随容器自动 resize；缺少 xterm 时回退到清洗文本 `<pre>`。
- `PtyRun` 同时保留 `output`（原始 ANSI）与 `text`（清洗文本），HTTP API 不会丢失颜色信息。

## 安全

- 外部 agent 的命令不逐条经过 harness 审批。
- **宿主网络**：`network: host` 的 CLI 在每次启动前审批。交互 CLI 逐次询问；非交互（含 Web 编排）需要 `HARNESS_EXTERNAL_NETWORK_APPROVED=1` 或 Agent 页勾选「外部 agent 联网」。
- `read-only` 自动；`workspace-write` / `danger-full-access` 需要显式批准（Agent 页勾选「外部 agent 写工作区」）。
- cwd 固定工作区；输出截断；超时/中断会 kill。
- 外部 agent 不能回调 harness 工具。

## 限制

- 流式输出按 CLI stdout 行增量；Codex/Claude JSONL 解析是通用字段提取。
- 外部节点验收失败会带失败信息重试，最多 `maxRetries`。
- 不支持外部 agent 的 harness 工具/MCP。
- Web 里没有逐次弹窗通道，所以联网/写工作区只能在 Agent 页预先授权。
