/**
 * OpenAI 兼容适配器（OpenAI / DeepSeek / vLLM / Ollama / 任何 OpenAI 协议的网关）。
 *
 * 职责边界：把厂商协议差异吃干净，只向外吐 StreamChunk。
 * 不做重试 —— 一次流 = 一次尝试，重试属于 loop 外层策略。
 */

import type { ChatMessage, LlmAdapter, LlmRequest, StreamChunk, FinishReason } from '../../../kernel/events.ts';

export interface OpenAiConfig {
  apiKey?: string;
  baseUrl?: string;
  /** 适配器 id（默认 openai；本地/兼容网关可自定义） */
  id?: string;
  /** 本地端点允许无 key */
  allowNoKey?: boolean;
  /** 额外请求头，例如某些网关要的 X-Org-Id */
  headers?: Record<string, string>;
}

interface OpenAiMessage {
  role: string;
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
}

export function toOpenAiMessages(messages: ChatMessage[]): OpenAiMessage[] {
  return messages.map((message) => {
    if (message.role === 'assistant') {
      const out: OpenAiMessage = { role: 'assistant', content: message.content || null };
      if (message.toolCalls?.length) {
        out.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function' as const,
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      return out;
    }
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.toolCallId ?? '', content: message.content };
    }
    return { role: message.role, content: message.content };
  });
}

function mapFinish(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
      return 'tool-calls';
    case 'length':
      return 'max-tokens';
    case 'stop':
    case 'end_turn':
      return 'stop';
    default:
      return 'stop';
  }
}

export class OpenAiAdapter implements LlmAdapter {
  readonly id: string;
  private config: OpenAiConfig;

  constructor(config: OpenAiConfig) {
    if (!config.apiKey && config.allowNoKey !== true) throw new Error('OpenAiAdapter 需要 apiKey');
    this.id = config.id ?? 'openai';
    this.config = { baseUrl: 'https://api.openai.com/v1', ...config };
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const url = `${(this.config.baseUrl ?? '').replace(/\/$/, '')}/chat/completions`;
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOpenAiMessages(req.messages),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    // 推理强度：OpenAI o 系列 / 兼容网关认这个字段；不认的网关会忽略未知字段
    if (req.reasoningEffort !== undefined) body.reasoning_effort = req.reasoningEffort;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.config.apiKey ? { authorization: `Bearer ${this.config.apiKey}` } : {}),
          ...(this.config.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      yield { kind: 'finish', reason: 'error', error: { code: 'NETWORK_ERROR', message, retryable: true } };
      return;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      yield {
        kind: 'finish',
        reason: 'error',
        error: {
          code: `HTTP_${response.status}`,
          message: text.slice(0, 800) || response.statusText,
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
        },
      };
      return;
    }
    if (!response.body) {
      yield { kind: 'finish', reason: 'error', error: { code: 'EMPTY_RESPONSE', message: '响应没有 body' } };
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishReason: FinishReason = 'stop';
    let sawToolCall = false;

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf('\n\n');

          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (payload === '[DONE]' || payload === '') continue;

            let json: any;
            try {
              json = JSON.parse(payload);
            } catch {
              continue;
            }

            if (json.usage) {
              yield {
                kind: 'usage',
                input: json.usage.prompt_tokens ?? 0,
                output: json.usage.completion_tokens ?? 0,
              };
            }

            const choice = json.choices?.[0];
            if (!choice) continue;
            const delta = choice.delta ?? {};

            if (typeof delta.content === 'string' && delta.content.length > 0) {
              yield { kind: 'text', delta: delta.content };
            }
            if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
              yield { kind: 'reasoning', delta: delta.reasoning_content };
            }
            for (const call of delta.tool_calls ?? []) {
              sawToolCall = true;
              yield {
                kind: 'tool-call',
                index: call.index ?? 0,
                id: call.id,
                name: call.function?.name,
                argumentsDelta: call.function?.arguments,
              };
            }
            if (choice.finish_reason) finishReason = mapFinish(choice.finish_reason);
          }
        }
      }
    } catch (err) {
      if (req.signal.aborted) {
        yield { kind: 'finish', reason: 'aborted' };
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      yield { kind: 'finish', reason: 'error', error: { code: 'STREAM_ERROR', message, retryable: true } };
      return;
    } finally {
      reader.releaseLock();
    }

    yield { kind: 'finish', reason: finishReason === 'stop' && sawToolCall ? 'tool-calls' : finishReason };
  }
}

