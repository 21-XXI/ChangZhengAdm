/**
 * token 计量：先估算，再用真实 usage 校准。
 *
 * 两个必须分开的概念：
 * - estimate：对整段可见历史 + 工具 schema 的估算（用于压缩决策）
 * - baseline：上一次真实请求返回的 input tokens（含 system、工具 schema、缓存折扣等真实计费细节）
 *
 * 只信估算会漂（CJK 与代码差异很大）；只信 usage 会滞后（它是"上一次请求"的数值）。
 * 正确做法是：usage 定锚，之后新增的消息按估算累加。
 */

import type { ChatMessage, ToolSchema } from './events.ts';

/** CJK 字符按 ~1 token 估，其余按 4 字符 1 token。宁可高估，别低估。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80) cjk++;
    else other++;
  }
  return Math.ceil(cjk + other / 4);
}

export function estimateMessageTokens(message: ChatMessage): number {
  let total = 6 + estimateTokens(message.content);
  for (const call of message.toolCalls ?? []) {
    total += 6 + estimateTokens(call.name) + estimateTokens(call.arguments);
  }
  return total;
}

export function estimateToolSchemaTokens(tools: ToolSchema[]): number {
  let total = 0;
  for (const tool of tools) {
    total += estimateTokens(tool.name) + estimateTokens(tool.description);
    total += estimateTokens(JSON.stringify(tool.parameters));
  }
  return total;
}

export function estimateConversation(messages: ChatMessage[], tools: ToolSchema[]): number {
  let total = estimateToolSchemaTokens(tools);
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export interface Pressure {
  estimated: number;
  ratio: number;
  source: 'usage-baseline' | 'estimate-only';
}

export class TokenMeter {
  private baseline: { tokens: number; messageCount: number } | null = null;
  /** 调试/展示用：最近一次真实 usage */
  lastUsage: { input: number; output: number } | null = null;

  recordUsage(input: number, output: number, messageCount: number): void {
    this.baseline = { tokens: input, messageCount };
    this.lastUsage = { input, output };
  }

  /** 压缩后可见面变了，基线作废 */
  reset(): void {
    this.baseline = null;
  }

  pressure(messages: ChatMessage[], tools: ToolSchema[], contextWindow: number): Pressure {
    if (this.baseline && messages.length >= this.baseline.messageCount) {
      const delta = messages
        .slice(this.baseline.messageCount)
        .reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      const estimated = this.baseline.tokens + delta;
      return {
        estimated,
        ratio: estimated / contextWindow,
        source: 'usage-baseline',
      };
    }
    const estimated = estimateConversation(messages, tools);
    return { estimated, ratio: estimated / contextWindow, source: 'estimate-only' };
  }
}
