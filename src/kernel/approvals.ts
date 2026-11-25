/**
 * 审批 seam：把"需要人点头"的能力从工具里解耦出来。
 *
 * 三条纪律（抄 DSH 的结论）：
 * 1. 只有 allowed-once 放行；rejected / cancelled / unavailable 一律拒绝。
 * 2. **决定不缓存**：每次调用都要重新问。用户点过一次"允许"不代表永远允许。
 * 3. 没有审批通道（无 TTY、headless）= unavailable = 拒绝，绝不静默放行。
 */

import type { ToolHooks } from './tools/pipeline.ts';
import type { AllowRule } from './allowlist.ts';

export type ApprovalPolicy = 'ask' | 'deny';
export type ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable';

export interface ApprovalRequest {
  callId: string;
  tool: string;
  displayReason: string;
  args: Record<string, unknown>;
}

export type ApprovalHandler = (request: ApprovalRequest) => Promise<ApprovalOutcome>;

export interface AllowlistLike {
  match(tool: string, args: Record<string, unknown>): AllowRule | null;
}

export interface ApprovalOptions {
  policy?: ApprovalPolicy;
  handler?: ApprovalHandler;
  onDecision?: (request: ApprovalRequest, outcome: ApprovalOutcome) => void;
  /** 用户显式加入白名单的规则：命中就直接放行，不弹审批 */
  allowlist?: AllowlistLike;
  /**
   * 强制逐次审批（例如沙箱隔离不完整时的 shell）：返回警告文本即跳过白名单。
   * 返回 null 表示按常规流程。
   */
  forceAskFor?: (tool: string) => string | null;
}

/** 从工具参数里挑一句给人看的话，别把整坨 JSON 拍到用户脸上。 */
export function describeCall(toolName: string, args: Record<string, unknown>): string {
  if (typeof args.command === 'string') return `${toolName}: ${args.command.slice(0, 200)}`;
  if (typeof args.path === 'string') return `${toolName}: ${args.path}`;
  return toolName;
}

export function createApprovalHooks(options: ApprovalOptions = {}): ToolHooks {
  const policy = options.policy ?? 'ask';

  return {
    async preExecute(call, tool) {
      if (!tool.requiresApproval) return { kind: 'allow' };

      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.arguments || '{}');
      } catch {
        // 参数坏掉时仍要问人，但不影响展示
      }

      // --deny-exec 是显式更强的意图：即使有白名单也不放行
      if (policy === 'deny') {
        return { kind: 'deny', reason: '当前策略禁止执行需要批准的操作（--deny-exec）' };
      }

      // 隔离不完整（或没有沙箱）时，shell 每次都要问：白名单不得绕过
      const forced = options.forceAskFor?.(tool.name) ?? null;

      // 白名单只跳过审批，不放宽 scope / 沙箱
      if (!forced && options.allowlist?.match(tool.name, args)) return { kind: 'allow' };

      const request: ApprovalRequest = {
        callId: call.callId,
        tool: tool.name,
        displayReason: forced ? `${forced} · ${describeCall(tool.name, args)}` : describeCall(tool.name, args),
        args,
      };

      if (!options.handler) {
        // 没有通道 → 交给 pipeline 变成 APPROVAL_UNAVAILABLE
        return { kind: 'ask', displayReason: request.displayReason };
      }

      const outcome = await options.handler(request);
      options.onDecision?.(request, outcome);
      if (outcome === 'allowed-once') return { kind: 'allow' };
      return { kind: 'deny', reason: `未获批准（${outcome}）：${request.displayReason}` };
    },
  };
}
