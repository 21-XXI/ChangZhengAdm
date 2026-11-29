# 供应商与模型接入

配置文件：`<workspace>/.harness/providers.json`（可从根目录 `providers.example.json` 复制）。
密钥只写环境变量名，**不写进文件、不写进日志**。

## 结构

```json
{
  "version": 1,
  "defaultProvider": "deepseek",
  "providers": {
    "local": {
      "title": "本地 Ollama",
      "kind": "openai",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "allowNoKey": true
    },
    "my-proxy": {
      "kind": "openai",
      "baseUrl": "https://proxy.example/v1",
      "apiKeyEnv": "MY_PROXY_KEY",
      "headers": { "x-org": "${MY_ORG}" },
      "models": { "my-model": { "contextWindow": 128000 } }
    }
  }
}
```

- `kind`：`openai`（含 DeepSeek/Kimi/Qwen/GLM/OpenRouter/Ollama/vLLM）、`anthropic`、`gemini`。
- 内置新增：`opencode`（OpenCode Zen，`OPENCODE_API_KEY`）、`qwen`（百炼兼容模式，`DASHSCOPE_API_KEY`）、`doubao`（火山方舟，`ARK_API_KEY`）。
- 文件里的供应商会按字段覆盖内置同名项；新增 id 直接可用。
- 没有 `providers.json` 时保留旧行为：`HARNESS_API_KEY` / `OPENAI_API_KEY` + `HARNESS_BASE_URL`。
- 本地端点可 `allowNoKey: true`；云端缺 key 会直接报 `MISSING_API_KEY`。

## 在 Agent 配置里选供应商

`.harness/agents.json` 的 `model` 段：

```json
{ "provider": "my-proxy", "model": "my-model", "apiKeyEnv": "MY_PROXY_KEY" }
```

- `provider` 缺省用 `defaultProvider`（再缺省 `deepseek`）。
- `baseUrl` 可临时覆盖供应商地址（适合一次性代理）。
- `apiKeyEnv` 可覆盖供应商的 key 变量名；仍会回退 `HARNESS_API_KEY`。

## 协议能力

| kind | 流式 | 工具调用 | system | 备注 |
|---|---|---|---|---|
| `openai` | ✓ | ✓ | ✓ | `stream_options.include_usage` |
| `anthropic` | ✓ | ✓ | ✓ | Messages API / tool_use / tool_result |
| `gemini` | ✓ | ✓ | ✓ | streamGenerateContent + functionCall |

## 测试

- 契约/mock：`test/llm-providers.test.ts` 用本地 HTTP 服务模拟三家流式响应；CI 不需要真实 key。
- live smoke：设置对应环境变量后可手工对真实端点跑；自动化测试默认不联网。
