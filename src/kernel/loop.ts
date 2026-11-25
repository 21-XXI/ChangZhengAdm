/**
 * AgentLoop：turn / step 状态机。整个内核的心脏。
 *
 * 一次 step = 一次模型请求 + 它发起的整批工具调用；一次 turn = 零个或多个 step。
 * 继续下一步的条件只有两个：这一批里有 tool_calls，或者运行中有人插话（next-step 输入）。
 */

import type { ChatMessage, LlmAdapter, StreamChunk, ToolCallBlock, TurnEndReason } from './events.ts';
import type { CompactionConfig, CompactResult } from './compact.ts';
import { compactSession } from './compact.ts';
import { newId } from './ids.ts';
import { renderTurnContext } from './prompt/context.ts';
import type { Session } from './session.ts';
import type { ToolHooks, ToolResult } from './tools/pipeline.ts';
import type { ToolRegistry } from './tools/registry.ts';
import { executeBatch } from './tools/executor.ts';
import type { TokenMeter } from './tokens.ts';
import type { PricingTable } from './pricing.ts';
import { costOf } from './pricing.ts';

export interface LoopDeps {
  session: Session;
  registry: ToolRegistry;
  llm: LlmAdapter;
  model: string;
  maxParallel?: number;
  maxSteps?: number;
  hooks?: ToolHooks;
  meter?: TokenMeter;
  compaction?: CompactionConfig;
  /** 固定推理强度；运行期可切换时优先用 getReasoningEffort */
  reasoningEffort?: 'low' | 'medium' | 'high';
  getReasoningEffort?: () => 'low' | 'medium' | 'high' | undefined;
  onCompact?: (result: CompactResult) => void;
  onText?: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolStart?: (call: ToolCallBlock) => void;
  onToolResult?: (result: ToolResult) => void;
  /**
   * 首轮上下文注入（记忆胶囊等）：只在该会话还没有 assistant 消息时调用一次。
   * 放在 user/message 之前、system 段之后，返回空串或 null 表示不注入。
   */
  contextProvider?: (info: { turn: number; userMessages: string[] }) => string | null;
  /** 模型重试：只在还没有任何输出/工具调用/用量时重试（默认 2 次，200ms 指数退避） */
  retry?: { attempts?: number; baseDelayMs?: number };
  /** 成本定价；没配价格时只按 token 预算，不假装成本为 0 */
  pricing?: PricingTable;
  /** 会话级预算：token 总量或美元成本超限就结束本轮 */
  budget?: { maxTokens?: number; maxCostUsd?: number };
}

export interface TurnResult {
  turn: number;
  reason: TurnEndReason;
  steps: number;
}

const DEFAULT_MAX_STEPS = 50;

/** 会话累计 usage（跨 turn） */
function usedTokens(session: Session): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const event of session.events) {
    if (event.type !== 'assistant/message') continue;
    const usage = event.data.usage as { inputTokens?: number; outputTokens?: number } | undefined;
    input += usage?.inputTokens ?? 0;
    output += usage?.outputTokens ?? 0;
  }
  return { input, output };
}

interface PendingToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 把流式分片里的 tool-call 增量按 index 聚合成完整调用。 */
function assembleToolCalls(pending: Map<number, PendingToolCall>): ToolCallBlock[] {
  return [...pending.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id || newId('call'),
      name: call.name,
      arguments: call.arguments || '{}',
    }));
}

export async function runTurn(
  deps: LoopDeps,
  turn: number,
  userMessages: string[],
  signal: AbortSignal,
): Promise<TurnResult> {
  const { session, registry, llm, model } = deps;
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;

  session.append('turn/start', { turn });
  // 首轮注入记忆胶囊：只做一次，之后它是稳定前缀的一部分（不每轮重写）
  if (turn === 1 && deps.contextProvider && !session.events.some((event) => event.type === 'assistant/message')) {
    try {
      const extra = deps.contextProvider({ turn, userMessages });
      if (extra && extra.trim()) session.append('system/message', { content: extra.trim() });
    } catch {
      // 记忆不可用不能挡住这一轮
    }
  }
  for (const content of userMessages) {
    session.append('user/message', { content, source: 'user' });
  }
  // 可选：每轮注入运行时上下文。默认关闭 —— 追加在历史尾部才不会破坏已有前缀缓存。
  if (process.env.HARNESS_TURN_CONTEXT === '1') {
    session.append('system/message', { content: renderTurnContext({ turn }) });
  }
  session.flush();

  let steps = 0;
  let reason: TurnEndReason = { kind: 'complete' };
  const priorUsage = usedTokens(session);
  const budgetMessage = (input: number, output: number): string | null => {
    const budget = deps.budget;
    if (!budget) return null;
    if (typeof budget.maxTokens === 'number' && budget.maxTokens > 0 && input + output > budget.maxTokens) {
      return `预算超限：tokens ${input + output} > ${budget.maxTokens}`;
    }
    if (typeof budget.maxCostUsd === 'number' && budget.maxCostUsd > 0 && deps.pricing) {
      const cost = costOf(deps.pricing, model, { input, output });
      if (cost.usd !== null && cost.usd > budget.maxCostUsd) {
        return `预算超限：$${cost.usd.toFixed(4)} > $${budget.maxCostUsd}`;
      }
    }
    return null;
  };
  const initialBudget = budgetMessage(priorUsage.input, priorUsage.output);
  if (initialBudget) {
    session.append('turn/end', { turn, reason: { kind: 'error', message: initialBudget } });
    session.flush(true);
    return { turn, reason: { kind: 'error', message: initialBudget }, steps: 0 };
  }
  let turnInput = 0;
  let turnOutput = 0;

  try {
    for (let step = 1; step <= maxSteps; step++) {
      steps = step;
      session.append('step/start', { turn, step });
      // 立刻落盘：进程中途死掉时，日志里要能看出"这一步真的发过请求"
      session.flush();

      let messages: ChatMessage[] = session.deriveMessages();
      const schemas = registry.schemas();

      // 上下文预算：超过阈值就先压缩，再发请求
      if (deps.meter && deps.compaction?.enabled) {
        const pressure = deps.meter.pressure(messages, schemas, deps.compaction.contextWindow);
        if (pressure.ratio >= deps.compaction.thresholdRatio) {
          const result = await compactSession({
            session,
            llm,
            model,
            tools: schemas,
            retainRatio: deps.compaction.retainRatio,
            signal,
          });
          if (result.compacted) {
            deps.meter.reset();
            deps.onCompact?.(result);
            messages = session.deriveMessages();
          }
        }
      }

      const pending = new Map<number, PendingToolCall>();
      let text = '';
      let reasoning = '';
      let usage: { inputTokens: number; outputTokens: number } | undefined;
      let streamError: { code: string; message: string; retryable?: boolean } | undefined;
      let aborted = false;
      let budgetHit: string | null = null;

      // 一次 step 内允许重试，但仅在“什么都没交付”时：避免重复文本/重复工具调用
      const retryConfig = deps.retry ?? {};
      const maxRetries = Math.max(0, Math.min(5, retryConfig.attempts ?? 2));
      const baseDelayMs = Math.max(1, retryConfig.baseDelayMs ?? 200);
      let attemptsMade = 0;

      while (true) {
        pending.clear();
        text = '';
        reasoning = '';
        usage = undefined;
        streamError = undefined;
        aborted = false;

        for await (const chunk of llm.stream({
          model,
          messages,
          tools: schemas,
          reasoningEffort: deps.getReasoningEffort?.() ?? deps.reasoningEffort,
          signal,
        })) {
          switch (chunk.kind) {
            case 'text':
              text += chunk.delta;
              deps.onText?.(chunk.delta);
              break;
            case 'reasoning':
              reasoning += chunk.delta;
              deps.onReasoning?.(chunk.delta);
              break;
            case 'tool-call': {
              const current = pending.get(chunk.index) ?? { id: '', name: '', arguments: '' };
              if (chunk.id) current.id = chunk.id;
              if (chunk.name) current.name = chunk.name;
              if (chunk.argumentsDelta) current.arguments += chunk.argumentsDelta;
              pending.set(chunk.index, current);
              break;
            }
            case 'usage':
              usage = { inputTokens: chunk.input, outputTokens: chunk.output };
              deps.meter?.recordUsage(chunk.input, chunk.output, messages.length);
              turnInput += chunk.input;
              turnOutput += chunk.output;
              budgetHit = budgetMessage(priorUsage.input + turnInput, priorUsage.output + turnOutput);
              break;
            case 'finish': {
              if (chunk.reason === 'aborted') aborted = true;
              if (chunk.reason === 'error') {
                streamError = {
                  code: chunk.error?.code ?? 'STREAM_ERROR',
                  message: chunk.error?.message ?? '模型流式请求失败',
                  retryable: chunk.error?.retryable === true,
                };
              }
              break;
            }
          }
          if (signal.aborted) {
            aborted = true;
            break;
          }
          if (budgetHit) break;
        }

        if (aborted || !streamError) break;
        const untouched = text.length === 0 && reasoning.length === 0 && pending.size === 0 && usage === undefined;
        if (!streamError.retryable || !untouched || attemptsMade >= maxRetries || signal.aborted) break;
        attemptsMade += 1;
        await sleep(baseDelayMs * 2 ** (attemptsMade - 1), signal);
        if (signal.aborted) {
          aborted = true;
          break;
        }
      }

      const toolCalls = assembleToolCalls(pending);
      // 思考也落事件：聊天里默认收起，但刷新后要能重放（不投影进模型历史）
      const flushReasoning = (): void => {
        if (reasoning.trim().length === 0) return;
        session.append('assistant/reasoning', { turn, step, content: reasoning });
        reasoning = '';
      };

      if (budgetHit) {
        flushReasoning();
        if (text.length > 0) {
          session.append('assistant/message', {
            turn,
            step,
            message: { role: 'assistant', content: text },
            usage,
          });
        }
        session.append('step/end', { turn, step });
        reason = { kind: 'error', message: budgetHit };
        break;
      }

      if (aborted) {
        // 中断：保留已交付的文本前缀，丢掉不完整的工具调用（宁可少做，也不能留下未配对的调用）
        flushReasoning();
        if (text.length > 0) {
          session.append('assistant/message', {
            turn,
            step,
            message: { role: 'assistant', content: text },
            interrupted: true,
          });
        }
        session.append('step/end', { turn, step });
        reason = { kind: 'aborted', reason: 'user' };
        break;
      }

      if (streamError) {
        flushReasoning();
        if (text.length > 0) {
          session.append('assistant/message', {
            turn,
            step,
            message: { role: 'assistant', content: text },
            usage,
          });
        }
        session.append('step/end', { turn, step });
        reason = { kind: 'error', message: `${streamError.code}: ${streamError.message}` };
        break;
      }

      // 注意：空 toolCalls 不能写成 undefined 键 —— JSON 往返会丢键，导致"内存态 ≠ 回放态"
      flushReasoning();
      const assistantMessage: ChatMessage = { role: 'assistant', content: text };
      if (toolCalls.length > 0) assistantMessage.toolCalls = toolCalls;
      session.append('assistant/message', {
        turn,
        step,
        message: assistantMessage,
        usage,
      });

      if (toolCalls.length === 0) {
        session.append('step/end', { turn, step });
        reason = { kind: 'complete' };
        break;
      }

      for (const call of toolCalls) {
        session.append('tool/call', { callId: call.id, name: call.name, arguments: call.arguments });
        deps.onToolStart?.(call);
      }
      // 执行前落盘：万一工具跑飞/进程被杀，恢复时才知道"曾经想执行什么"
      session.flush();

      const results = await executeBatch(
        toolCalls.map((call) => ({ callId: call.id, name: call.name, arguments: call.arguments })),
        registry,
        {
          signal,
          hooks: deps.hooks,
          maxParallel: deps.maxParallel,
          makeContext: (call) => ({
            signal,
            sessionId: session.id,
            cwd: session.meta.cwd,
            callId: call.callId,
          }),
        },
      );

      for (const result of results) {
        session.append('tool/result', {
          callId: result.callId,
          name: result.name,
          content: result.content,
          isError: result.isError,
        });
        deps.onToolResult?.(result);
      }

      session.append('step/end', { turn, step });
      session.flush();

      if (signal.aborted) {
        reason = { kind: 'aborted', reason: 'user' };
        break;
      }

      if (step === maxSteps) {
        reason = { kind: 'error', message: `超过最大步数 ${maxSteps}` };
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    reason = { kind: 'error', message };
  }

  session.append('turn/end', { turn, reason });
  session.flush(true);
  return { turn, reason, steps };
}

/** 可被 abort 打断的等待：退避期间用户取消要立刻返回 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
