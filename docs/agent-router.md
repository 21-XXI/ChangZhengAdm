# Agent Router（外部 agent 壳）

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
    }
  }
}
```

占位符：`{prompt}`、`{cwd}`、`{sandbox}`。

**PATH 自动发现**：没有配置文件时，会检查 PATH 中是否存在 `codex` / `claude`；存在就自动可用。文件里的同名条目按字段覆盖内置模板（`command` 可写绝对路径）。

## 使用

- Agent 页：执行后端选 `codex` / `dsh`。
- 任务图角色编辑：执行后端选外部 agent。
- 写工作区需要勾选「外部 agent 写工作区」；否则 CLI 走审批，Web 直接拒绝。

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
