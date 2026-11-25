/**
 * Anthropic Messages 原生适配器。
 *
 * 只把协议差异收在这里：system 单独、tool_use/tool_result content blocks、
 * SSE 事件（message_start/content_block_delta/message_delta）→ 统一 StreamChunk。
 * 不重试；一次 stream = 一次尝试。
 */

import type { ChatMessage, FinishReason, LlmAdapter, LlmRequest, StreamChunk } from '../../../kernel/events.ts';

export interface AnthropicConfig {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  /** 默认最大输出；请求里没给时用 */
  maxTokens?: number;
}

type Block = Record<string, unknown>;

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function textBlocks(content: string): Block[] {
  return content ? [{ type: 'text', text: content }] : [];
}

export function toAnthropicMessages(messages: ChatMessage[]): {
  system: string;
  messages: Array<{ role: 'user' | 'assistant'; content: Block[] }>;
} {
  const system: string[] = [];
  const out: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: Block[]) => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };

  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content);
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: Block[] = textBlocks(message.content);
      for (const call of message.toolCalls ?? []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: parseArgs(call.arguments) });
      }
      push('assistant', blocks);
      continue;
    }
    if (message.role === 'tool') {
      push('user', [
        {
          type: 'tool_result',
          tool_use_id: message.toolCallId ?? '',
          content: message.content,
        },
      ]);
      continue;
    }
    push('user', textBlocks(message.content));
  }
  return { system: system.join('\n\n'), messages: out };
}

function mapStop(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'tool_use':
      return 'tool-calls';
    case 'max_tokens':
      return 'max-tokens';
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    default:
      return 'stop';
  }
}

export class AnthropicAdapter implements LlmAdapter {
  readonly id = 'anthropic';
  private config: AnthropicConfig;

  constructor(config: AnthropicConfig) {
    if (!config.apiKey) throw new Error('AnthropicAdapter 需要 apiKey');
    this.config = { baseUrl: 'https://api.anthropic.com', ...config };
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const base = (this.config.baseUrl ?? '').replace(/\/$/, '');
    const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
    const converted = toAnthropicMessages(req.messages);
    const body: Record<string, unknown> = {
      model: req.model,
      max_tokens: req.maxTokens ?? this.config.maxTokens ?? 4096,
      messages: converted.messages,
      stream: true,
    };
    if (converted.system) body.system = converted.system;
    if (req.tools?.length) {
      body.tools = req.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }));
    }
    if (req.temperature !== undefined) body.temperature = req.temperature;

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.config.apiKey,
          'anthropic-version': '2023-06-01',
          ...(this.config.headers ?? {}),
        },
        body: JSON.stringify(body),
        signal: req.signal,
      });
    } catch (error) {
      yield {
        kind: 'finish',
        reason: 'error',
        error: { code: 'NETWORK_ERROR', message: error instanceof Error ? error.message : String(error), retryable: true },
      };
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
    let inputTokens = 0;
    let outputTokens = 0;

    const handleFrame = (frame: string): StreamChunk[] => {
      const chunks: StreamChunk[] = [];
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        let json: any;
        try {
          json = JSON.parse(payload);
        } catch {
          continue;
        }
        if (json.type === 'error') {
          chunks.push({
            kind: 'finish',
            reason: 'error',
            error: { code: json.error?.type ?? 'API_ERROR', message: String(json.error?.message ?? 'Anthropic 返回错误') },
          });
          continue;
        }
        if (json.type === 'message_start') {
          inputTokens = json.message?.usage?.input_tokens ?? inputTokens;
          continue;
        }
        if (json.type === 'content_block_start' && json.content_block?.type === 'tool_use') {
          chunks.push({
            kind: 'tool-call',
            index: json.index ?? 0,
            id: json.content_block.id,
            name: json.content_block.name,
            argumentsDelta: '',
          });
          continue;
        }
        if (json.type === 'content_block_delta') {
          const delta = json.delta ?? {};
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            chunks.push({ kind: 'text', delta: delta.text });
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            chunks.push({ kind: 'tool-call', index: json.index ?? 0, argumentsDelta: delta.partial_json });
          } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
            chunks.push({ kind: 'reasoning', delta: delta.thinking });
          }
          continue;
        }
        if (json.type === 'message_delta') {
          if (json.delta?.stop_reason) finishReason = mapStop(json.delta.stop_reason);
          if (json.usage?.output_tokens !== undefined) outputTokens = json.usage.output_tokens;
        }
      }
      return chunks;
    };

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
          for (const chunk of handleFrame(frame)) {
            if (chunk.kind === 'finish' && chunk.reason === 'error') {
              yield chunk;
              return;
            }
            yield chunk;
          }
        }
      }
    } catch (error) {
      if (req.signal.aborted) {
        yield { kind: 'finish', reason: 'aborted' };
        return;
      }
      yield {
        kind: 'finish',
        reason: 'error',
        error: { code: 'STREAM_ERROR', message: error instanceof Error ? error.message : String(error), retryable: true },
      };
      return;
    } finally {
      reader.releaseLock();
    }

    if (inputTokens > 0 || outputTokens > 0) {
      yield { kind: 'usage', input: inputTokens, output: outputTokens };
    }
    yield { kind: 'finish', reason: finishReason };
  }
}
