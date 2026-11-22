/**
 * PTC 工具：把本会话的工具菜单绑成程序里的 `tools.*`，一次调用批量执行。
 *
 * 两条边界：
 * 1. **需要审批的工具不进 PTC**。程序里没有人在旁边点"允许"，把它放进去等于绕过审批；
 *    要跑 shell 就在会话里单独调（那一次会被审批/拒绝）。
 * 2. **程序里的每次工具调用都要留下记录**。PTC 返回里带 calls 清单（名字、参数预览、
 *    成败、耗时），所以"模型看到过什么"仍然能在事件日志的这条工具结果里复现。
 *
 * 结果：成功时把 返回值/日志/调用清单 渲染成文本；失败时抛 HarnessError（带日志），
 * 让模型能按失败类型自我修正。
 */

import { HarnessError, newId } from '../../../kernel/ids.ts';
import { runTool } from '../../../kernel/tools/pipeline.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';
import type { PtcFailureKind } from './runtime.ts';
import { renderPtcResult, runPtcProgram } from './runtime.ts';

export interface PtcToolOptions {
  /**
   * 延迟取工具清单：ptc 工具自己也在同一个清单里（调用时会被过滤掉）。
   * 用清单而不是注册表，是为了让编排器的节点也能拿到同一份工具集。
   */
  getTools: () => ToolDef[];
  /** 程序默认超时（毫秒），默认 30s */
  timeoutMs?: number;
  maxCalls?: number;
}

const PTC_ERROR_CODES: Record<PtcFailureKind, string> = {
  exception: 'PTC_EXCEPTION',
  timeout: 'PTC_TIMEOUT',
  abort: 'PTC_ABORTED',
  'invalid-output': 'PTC_INVALID_OUTPUT',
  'output-limit': 'PTC_OUTPUT_LIMIT',
  protocol: 'PTC_PROTOCOL',
};

export function createPtcTool(options: PtcToolOptions): ToolDef<{ program: string; timeoutMs?: number; maxCalls?: number }> {
  return defineTool<{ program: string; timeoutMs?: number; maxCalls?: number }>({
    name: 'ptc',
    description: [
      '在一段 JS 程序里批量调用工具（Programmatic Tool Calling）。',
      '程序里 `tools.<工具名>(参数对象)` 会调用本会话的一个工具，返回它的结构化结果；',
      '`console.log(...)` 的内容会作为日志带回；用 `return` 交回一个可 JSON 序列化的结果。',
      '',
      '可用的工具：本会话工具菜单里所有**不需要人工批准**的工具（shell 需要审批，不在其中）。',
      '适合：扫几十个文件、按清单逐个读、需要循环取数的调查。',
      '不适合：单次调用（直接调更便宜）、改源码（写操作应在会话里逐个可见，不要在程序里批量改）。',
      '限制：单次最多 64 次工具调用，默认 30s；超限显式失败，不会静默截断。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        program: {
          type: 'string',
          description: '函数体形式的 JS 程序：允许顶层 await 与 return；只能通过 tools.* 调工具',
        },
        timeoutMs: { type: 'number', description: '覆盖默认超时（毫秒，上限 120000）' },
        maxCalls: { type: 'number', description: '覆盖单次程序的最大工具调用次数（默认 64）' },
      },
      required: ['program'],
    },
    // 程序内部可能写文件：与其它工具互斥，不做并发
    isConcurrencySafe: () => false,
    timeoutMs: 121_000,
    async run(args, ctx) {
      const program = typeof args.program === 'string' ? args.program.trim() : '';
      if (!program) throw new HarnessError('PTC_EMPTY_PROGRAM', 'program 不能为空');

      const available = options.getTools().filter((tool) => tool.name !== 'ptc' && !tool.requiresApproval);
      if (available.length === 0) {
        throw new HarnessError(
          'PTC_NO_TOOLS',
          '当前会话没有可用于 PTC 的工具：需要人工批准的工具不能放进程序，请直接调用它们',
        );
      }

      const bindings: Record<string, (callArgs: unknown) => Promise<unknown>> = {};
      for (const tool of available) {
        bindings[tool.name] = async (callArgs: unknown) => {
          const payload =
            callArgs && typeof callArgs === 'object' && !Array.isArray(callArgs)
              ? (callArgs as Record<string, unknown>)
              : {};
          const callId = newId('ptc');
          const result = await runTool(
            tool,
            { callId, name: tool.name, arguments: JSON.stringify(payload) },
            { signal: ctx.signal, sessionId: ctx.sessionId, cwd: ctx.cwd, callId },
          );
          if (result.isError) {
            // 让程序里的 try/catch 拿到的是一条人能读的错误，而不是一个空对象
            throw new Error(result.content);
          }
          // 结构化结果优先；有的工具只给渲染文本（例如 read 的带行号输出），就退回文本
          return result.value === undefined ? result.content : result.value;
        };
      }

      const outcome = await runPtcProgram({
        program,
        bindings,
        timeoutMs: args.timeoutMs ?? options.timeoutMs,
        maxCalls: args.maxCalls ?? options.maxCalls,
        signal: ctx.signal,
      });

      if (outcome.error) {
        throw new HarnessError(PTC_ERROR_CODES[outcome.error.kind], renderPtcResult(outcome));
      }
      return outcome;
    },
    render(_args, value) {
      return renderPtcResult(value as Parameters<typeof renderPtcResult>[0]);
    },
  });
}

/**
 * PTC 模式下把 ptc 工具补进菜单。
 *
 * 用 `enabled` 而不是 WorkMode：工具层不该认识"模式"这个配置概念；
 * 模式由调用方解析成布尔值再传进来。
 */
export function ensurePtcTool(tools: ToolDef[], enabled: boolean): ToolDef[] {
  if (!enabled || tools.some((tool) => tool.name === 'ptc')) return tools;
  tools.push(createPtcTool({ getTools: () => tools }));
  return tools;
}

