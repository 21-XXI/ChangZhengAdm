/**
 * 工具注册表。
 *
 * 工具是"一份声明 + 一个执行体"，不是裸函数：schema、渲染、并发安全标记都跟着走，
 * 这样 loop 永远不需要知道具体工具长什么样。
 */

import type { ToolSchema } from '../events.ts';
import { HarnessError } from '../ids.ts';

export interface ToolContext {
  signal: AbortSignal;
  sessionId: string;
  cwd: string;
  callId: string;
}

export interface ToolDef<A = any> {
  name: string;
  description: string;
  /** JSON Schema（object 根） */
  parameters: Record<string, unknown>;
  /** value → 给模型看的文本；缺省 JSON.stringify */
  render?: (args: A, value: unknown) => string;
  /** 只返回规范 JSON value，不碰文本 */
  run: (args: A, ctx: ToolContext) => Promise<unknown>;
  /** true = 可与其他安全工具并发；false/缺省 = 独占并形成屏障 */
  isConcurrencySafe?: (args: A) => boolean;
  /** true = 必须先经人工批准（审批通道不可用时一律拒绝） */
  requiresApproval?: boolean;
  timeoutMs?: number;
}

export function defineTool<A>(def: ToolDef<A>): ToolDef<A> {
  return def;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDef>();

  register(def: ToolDef): () => void {
    if (this.tools.has(def.name)) {
      throw new HarnessError('DUPLICATE_TOOL', `工具重名：${def.name}`);
    }
    this.tools.set(def.name, def);
    return () => {
      this.tools.delete(def.name);
    };
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

  list(): ToolDef[] {
    return [...this.tools.values()];
  }

  /** 给模型用的白名单：只有 name / description / parameters，执行体绝不出门。 */
  schemas(): ToolSchema[] {
    return this.list().map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
}
