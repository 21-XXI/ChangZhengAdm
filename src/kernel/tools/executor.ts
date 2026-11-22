/**
 * 批量执行器。
 *
 * 语义（照 DSH 抄的两条）：
 * - 按 isConcurrencySafe 分类：安全的一组并发跑，不安全的独占并形成屏障。
 * - 结果**按模型调用顺序**回收，绝不按完成顺序。
 * - 取消后：未分发的补 ABORTED_BEFORE_DISPATCH，保证 tool_call / tool_result 严格配对。
 */

import type { ToolCallInput, ToolHooks, ToolResult } from './pipeline.ts';
import { parseArgs, runTool } from './pipeline.ts';
import type { ToolContext, ToolDef, ToolRegistry } from './registry.ts';

export interface ExecuteBatchOptions {
  makeContext: (call: ToolCallInput) => ToolContext;
  hooks?: ToolHooks;
  maxParallel?: number;
  signal: AbortSignal;
}

function isSafe(tool: ToolDef, call: ToolCallInput): boolean {
  if (!tool.isConcurrencySafe) return false;
  try {
    return tool.isConcurrencySafe(parseArgs(call));
  } catch {
    return false;
  }
}

function unknownTool(call: ToolCallInput): ToolResult {
  return {
    callId: call.callId,
    name: call.name,
    content: `[UNKNOWN_TOOL] 没有名为 ${call.name} 的工具`,
    isError: true,
  };
}

function notDispatched(call: ToolCallInput): ToolResult {
  return {
    callId: call.callId,
    name: call.name,
    content: '[ABORTED_BEFORE_DISPATCH] 该调用未执行：轮次已取消',
    isError: true,
  };
}

export async function executeBatch(
  calls: ToolCallInput[],
  registry: ToolRegistry,
  options: ExecuteBatchOptions,
): Promise<ToolResult[]> {
  const results: ToolResult[] = new Array(calls.length);
  const maxParallel = Math.max(1, options.maxParallel ?? 10);
  let index = 0;

  const runOne = async (i: number, tool: ToolDef): Promise<void> => {
    results[i] = await runTool(tool, calls[i], options.makeContext(calls[i]), options.hooks);
  };

  while (index < calls.length) {
    if (options.signal.aborted) {
      for (let i = index; i < calls.length; i++) results[i] = notDispatched(calls[i]);
      break;
    }

    const call = calls[index];
    const tool = registry.get(call.name);
    if (!tool) {
      results[index] = unknownTool(call);
      index++;
      continue;
    }

    if (!isSafe(tool, call)) {
      // 独占：先跑它，前后都形成屏障
      await runOne(index, tool);
      index++;
      continue;
    }

    // 收集连续的"安全"调用，最多 maxParallel 个，一波并发
    const wave: number[] = [index];
    let next = index + 1;
    while (next < calls.length && wave.length < maxParallel) {
      const candidate = registry.get(calls[next].name);
      if (!candidate || !isSafe(candidate, calls[next])) break;
      wave.push(next);
      next++;
    }
    await Promise.all(wave.map((i) => runOne(i, registry.get(calls[i].name) as ToolDef)));
    index = next;
  }

  return results;
}
