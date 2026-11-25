/**
 * 工具流水线（M0 版）：
 *
 *   parse → validate → pre-execute → run(带超时) → render → post-execute
 *
 * 与 DSH 的差异：三段钩子简化为两个（pre / post），guard 合并进 pre 的 deny；
 * 审批（ask）留了位置但 M0 没有审批通道，因此一律拒绝 —— 宁可不做，也不静默放行。
 */

import type { ToolDef, ToolContext } from './registry.ts';
import { HarnessError, isAbortError } from '../ids.ts';

export type { ToolContext } from './registry.ts';

export interface ToolCallInput {
  callId: string;
  name: string;
  arguments: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
  /**
   * 工具 return 的规范 JSON value（不渲染）。
   * PTC 的绑定要结构化结果，不能拿渲染文本；它不进事件日志，模型的可见面仍然只有 content。
   */
  value?: unknown;
  meta?: Record<string, unknown>;
}

export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; displayReason: string };

export type PostToolDecision =
  | { kind: 'accept'; content?: string }
  | { kind: 'block'; feedback: string };

export interface ToolHooks {
  preExecute?: (call: ToolCallInput, tool: ToolDef) => PreToolDecision | Promise<PreToolDecision>;
  postExecute?: (
    call: ToolCallInput,
    tool: ToolDef,
    result: ToolResult,
  ) => PostToolDecision | Promise<PostToolDecision>;
}

const MAX_CONTENT_CHARS = 100_000;

export function parseArgs(call: ToolCallInput): Record<string, unknown> {
  const raw = call.arguments.trim();
  if (raw === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HarnessError('INVALID_ARGS', `参数不是合法 JSON：${raw.slice(0, 200)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HarnessError('INVALID_ARGS', '参数必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

/** 极简 schema 校验：required + 标量类型 + enum。够挡住模型手滑，不做完整 JSON Schema。 */
export function validateArgs(tool: ToolDef, args: Record<string, unknown>): string | null {
  const schema = tool.parameters as {
    required?: string[];
    properties?: Record<string, { type?: string; enum?: unknown[] }>;
  };
  for (const key of schema.required ?? []) {
    if (!(key in args) || args[key] === undefined || args[key] === null) {
      return `缺少必填参数：${key}`;
    }
  }
  for (const [key, spec] of Object.entries(schema.properties ?? {})) {
    if (!(key in args) || args[key] === undefined) continue;
    const value = args[key];
    const expected = spec.type;
    const actual = Array.isArray(value) ? 'array' : typeof value;
    if (expected && actual !== expected) {
      return `参数 ${key} 类型应为 ${expected}，收到 ${actual}`;
    }
    if (spec.enum && !spec.enum.includes(value)) {
      return `参数 ${key} 只允许：${spec.enum.join(' | ')}`;
    }
  }
  return null;
}

function defaultRender(value: unknown): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2);
}

function failure(call: ToolCallInput, code: string, message: string): ToolResult {
  return {
    callId: call.callId,
    name: call.name,
    content: `[${code}] ${message}`,
    isError: true,
  };
}

function rejectOnAbort(signal: AbortSignal, factory: () => Error): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(factory());
      return;
    }
    signal.addEventListener('abort', () => reject(factory()), { once: true });
  });
}

export async function runTool(
  tool: ToolDef,
  call: ToolCallInput,
  ctx: ToolContext,
  hooks?: ToolHooks,
): Promise<ToolResult> {
  let args: Record<string, unknown>;
  try {
    args = parseArgs(call);
  } catch (err) {
    if (err instanceof HarnessError) return failure(call, err.code, err.message);
    return failure(call, 'INVALID_ARGS', String(err));
  }

  const invalid = validateArgs(tool, args);
  if (invalid) return failure(call, 'INVALID_ARGS', invalid);

  if (hooks?.preExecute) {
    const decision = await hooks.preExecute(call, tool);
    if (decision.kind === 'deny') return failure(call, 'TOOL_DENIED', decision.reason);
    if (decision.kind === 'ask') {
      return failure(call, 'APPROVAL_UNAVAILABLE', `需要人工批准，但当前没有可用的审批通道：${decision.displayReason}`);
    }
  }

  const timeoutMs = tool.timeoutMs ?? 120_000;
  const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const signal = timeoutSignal ? AbortSignal.any([ctx.signal, timeoutSignal]) : ctx.signal;

  try {
    // 与信号赛跑：工具自己不理会 signal 时，也不能把整轮挂死
    const value = await Promise.race([
      tool.run(args, { ...ctx, signal }),
      rejectOnAbort(signal, () =>
        timeoutSignal?.aborted
          ? new HarnessError('TOOL_TIMEOUT', `超过 ${timeoutMs}ms 未完成`)
          : new HarnessError('ABORTED', '执行被取消'),
      ),
    ]);
    let content = tool.render ? tool.render(args, value) : defaultRender(value);
    if (content.length > MAX_CONTENT_CHARS) {
      content = content.slice(0, MAX_CONTENT_CHARS) + `\n…（已截断，原始长度 ${content.length} 字符）`;
    }
    const result: ToolResult = {
      callId: call.callId,
      name: call.name,
      content,
      isError: false,
      value,
    };

    if (hooks?.postExecute) {
      const post = await hooks.postExecute(call, tool, result);
      if (post.kind === 'block') {
        return { ...result, content: post.feedback, isError: true };
      }
      if (post.content !== undefined) {
        return { ...result, content: post.content };
      }
    }
    return result;
  } catch (err) {
    if (err instanceof HarnessError) return failure(call, err.code, err.message);
    if (isAbortError(err)) {
      return ctx.signal.aborted
        ? failure(call, 'ABORTED', '执行被取消')
        : failure(call, 'TOOL_TIMEOUT', `超过 ${timeoutMs}ms 未完成`);
    }
    const message = err instanceof Error ? err.message : String(err);
    return failure(call, 'TOOL_ERROR', message);
  }
}
