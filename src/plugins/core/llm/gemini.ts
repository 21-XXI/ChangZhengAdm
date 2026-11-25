/**
 * Google Gemini 原生适配器（generateContent + SSE 流）。
 *
 * 关键差异：contents/parts、systemInstruction、functionCall/functionResponse、
 * 工具声明放在 tools[0].functionDeclarations；usageMetadata 是累计值。
 */

import type { ChatMessage, FinishReason, LlmAdapter, LlmRequest, StreamChunk } from '../../../kernel/events.ts';

export interface GeminiConfig {
  apiKey: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  maxTokens?: number;
}

type Part = Record<string, unknown>;

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function toGeminiContents(messages: ChatMessage[]): {
  system: string;
  contents: Array<{ role: 'user' | 'model'; parts: Part[] }>;
} {
  const system: string[] = [];
  const contents: Array<{ role: 'user' | 'model'; parts: Part[] }> = [];
  const toolNames = new Map<string, string>();
  const push = (role: 'user' | 'model', parts: Part[]) => {
    if (parts.length === 0) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };

  for (const message of messages) {
    if (message.role === 'system') {
      system.push(message.content);
      continue;
    }
    if (message.role === 'assistant') {
      const parts: Part[] = message.content ? [{ text: message.content }] : [];
      for (const call of message.toolCalls ?? []) {
        toolNames.set(call.id, call.name);
        parts.push({ functionCall: { name: call.name, args: parseArgs(call.arguments) } });
      }
      push('model', parts);
      continue;
    }
    if (message.role === 'tool') {
      push('user', [
        {
          functionResponse: {
            name: toolNames.get(message.toolCallId ?? '') ?? 'tool',
            response: { content: message.content },
          },
        },
      ]);
      continue;
    }
    push('user', message.content ? [{ text: message.content }] : []);
  }
  return { system: system.join('\n\n'), contents };
}

function mapFinish(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case 'MAX_TOKENS':
      return 'max-tokens';
    case 'STOP':
      return 'stop';
    case 'SAFETY':
    case 'RECITATION':
      return 'stop';
    default:
      return 'stop';
  }
}

export class GeminiAdapter implements LlmAdapter {
  readonly id = 'gemini';
  private config: GeminiConfig;

  constructor(config: GeminiConfig) {
    if (!config.apiKey) throw new Error('GeminiAdapter 需要 apiKey');
    this.config = { baseUrl: 'https://generativelanguage.googleapis.com', ...config };
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    const base = (this.config.baseUrl ?? '').replace(/\/$/, '');
    const root = base.endsWith('/v1beta') ? base : `${base}/v1beta`;
    const url = `${root}/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(this.config.apiKey)}`;
    const converted = toGeminiContents(req.messages);
    const body: Record<string, unknown> = {
      contents: converted.contents,
      generationConfig: {
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.maxTokens !== undefined || this.config.maxTokens !== undefined
          ? { maxOutputTokens: req.maxTokens ?? this.config.maxTokens }
          : {}),
      },
    };
    if (converted.system) body.systemInstruction = { parts: [{ text: converted.system }] };
    if (req.tools?.length) {
      body.tools = [
        {
          functionDeclarations: req.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
          })),
        },
      ];
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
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
    let callIndex = 0;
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
            if (!payload) continue;
            let json: any;
            try {
              json = JSON.parse(payload);
            } catch {
              continue;
            }
            if (json.error) {
              yield {
                kind: 'finish',
                reason: 'error',
                error: { code: `GEMINI_${json.error.status ?? 'ERROR'}`, message: String(json.error.message ?? 'Gemini 返回错误') },
              };
              return;
            }
            const usage = json.usageMetadata;
            if (usage) {
              inputTokens = usage.promptTokenCount ?? inputTokens;
              outputTokens = usage.candidatesTokenCount ?? outputTokens;
            }
            const candidate = json.candidates?.[0];
            if (!candidate) continue;
            if (candidate.finishReason) finishReason = mapFinish(candidate.finishReason);
            for (const part of candidate.content?.parts ?? []) {
              if (typeof part.text === 'string' && part.text.length > 0) {
                if (part.thought === true) yield { kind: 'reasoning', delta: part.text };
                else yield { kind: 'text', delta: part.text };
              }
              if (part.functionCall?.name) {
                sawToolCall = true;
                yield {
                  kind: 'tool-call',
                  index: callIndex,
                  id: `call_${Date.now().toString(36)}_${callIndex}`,
                  name: String(part.functionCall.name),
                  argumentsDelta: JSON.stringify(part.functionCall.args ?? {}),
                };
                callIndex += 1;
              }
            }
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

    if (inputTokens > 0 || outputTokens > 0) yield { kind: 'usage', input: inputTokens, output: outputTokens };
    yield { kind: 'finish', reason: sawToolCall && finishReason === 'stop' ? 'tool-calls' : finishReason };
  }
}
