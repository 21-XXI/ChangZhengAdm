/**
 * 把 MCP 工具注册进本地工具表。
 *
 * 命名：`<prefix>__<tool>`（默认 prefix = 服务名），避免两个服务撞名。
 * 默认独占 + 需要批准：MCP 服务是外部进程，行为不可预判，宁可多问一次。
 */

import { HarnessError } from '../../kernel/ids.ts';
import type { ToolRegistry } from '../../kernel/tools/registry.ts';
import { defineTool } from '../../kernel/tools/registry.ts';
import type { McpClient } from './client.ts';

export interface McpToolInfo {
  /** 注册进工具表的全名（prefix__tool） */
  name: string;
  server: string;
  /** 服务端原始工具名 */
  originalName: string;
  description: string;
}

export interface McpRegistration {
  server: string;
  tools: string[];
  infos: McpToolInfo[];
  dispose: () => void;
}

export interface RegisterOptions {
  server: string;
  prefix?: string;
  requiresApproval?: boolean;
  concurrencySafe?: boolean;
  timeoutMs?: number;
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export async function registerMcpTools(
  registry: ToolRegistry,
  client: McpClient,
  options: RegisterOptions,
): Promise<McpRegistration> {
  const prefix = sanitize(options.prefix ?? options.server);
  const tools = await client.listTools();
  const disposers: Array<() => void> = [];
  const names: string[] = [];
  const infos: McpToolInfo[] = [];

  for (const tool of tools) {
    const fullName = `${prefix}__${sanitize(tool.name)}`;
    const description = tool.description ?? tool.name;
    const def = defineTool<Record<string, unknown>>({
      name: fullName,
      description: `[MCP:${options.server}] ${description}`,
      parameters:
        tool.inputSchema && typeof tool.inputSchema === 'object'
          ? tool.inputSchema
          : { type: 'object', properties: {} },
      requiresApproval: options.requiresApproval ?? true,
      isConcurrencySafe: () => options.concurrencySafe ?? false,
      timeoutMs: options.timeoutMs ?? 120_000,
      async run(args) {
        const result = await client.callTool(tool.name, args, options.timeoutMs ?? 120_000);
        if (result.isError) {
          throw new HarnessError('MCP_TOOL_ERROR', result.content || `MCP 工具 ${tool.name} 返回错误`);
        }
        return { text: result.content };
      },
      render(_args, value) {
        const text = (value as { text?: string }).text ?? '';
        return text;
      },
    });
    disposers.push(registry.register(def));
    names.push(fullName);
    infos.push({ name: fullName, server: options.server, originalName: tool.name, description });
  }

  return {
    server: options.server,
    tools: names,
    infos,
    dispose: () => {
      for (const dispose of disposers) dispose();
    },
  };
}

