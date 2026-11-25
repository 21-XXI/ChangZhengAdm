/**
 * MCP 配置与连接管理。
 *
 * 一个服务挂掉不能拖垮整个会话：连接失败就记一条警告并继续，已经注册的工具在断开时自动注销。
 */

import { existsSync, readFileSync } from 'node:fs';
import { HarnessError } from '../../kernel/ids.ts';
import type { ToolRegistry } from '../../kernel/tools/registry.ts';
import { McpClient } from './client.ts';
import type { McpRegistration } from './registry.ts';
import { registerMcpTools } from './registry.ts';
import { StdioTransport, HttpTransport } from './transport.ts';

export interface McpServerConfig {
  name: string;
  /** stdio（默认，用 command）或 http（用 url；MCP streamable HTTP） */
  type?: 'stdio' | 'http';
  command?: string;
  /** http 传输的端点 */
  url?: string;
  /** http 传输的额外请求头（例如 Authorization） */
  headers?: Record<string, string>;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  prefix?: string;
  /** 默认 true：外部进程的行为不可预判，默认需要人工批准 */
  approval?: boolean;
  concurrencySafe?: boolean;
  timeoutMs?: number;
}

export interface McpConfigFile {
  servers: McpServerConfig[];
}

export function loadMcpConfig(path: string): McpConfigFile {
  if (!existsSync(path)) {
    throw new HarnessError('MCP_CONFIG_NOT_FOUND', `找不到 MCP 配置文件：${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new HarnessError(
      'MCP_CONFIG_INVALID',
      `MCP 配置不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const servers = (parsed as { servers?: unknown })?.servers;
  if (!Array.isArray(servers)) {
    throw new HarnessError('MCP_CONFIG_INVALID', 'MCP 配置需要形如 {"servers":[...]}');
  }
  return {
    servers: servers.map((raw, index) => {
      const server = raw as Partial<McpServerConfig>;
      if (typeof server.name !== 'string' || !server.name.trim()) {
        throw new HarnessError('MCP_CONFIG_INVALID', `第 ${index + 1} 个服务缺少 name`);
      }
      const hasCommand = typeof server.command === 'string' && server.command.trim().length > 0;
      const hasUrl = typeof server.url === 'string' && server.url.trim().length > 0;
      const type = server.type === 'http' ? 'http' : server.type === 'stdio' ? 'stdio' : hasUrl ? 'http' : 'stdio';
      if (type === 'http' && !hasUrl) {
        throw new HarnessError('MCP_CONFIG_INVALID', `服务 ${server.name} 是 http 传输，必须提供 url`);
      }
      if (type === 'stdio' && !hasCommand) {
        throw new HarnessError('MCP_CONFIG_INVALID', `服务 ${server.name} 缺少 command`);
      }
      return {
        name: server.name,
        type,
        command: hasCommand ? server.command : undefined,
        url: hasUrl ? String(server.url).trim() : undefined,
        headers: server.headers,
        args: Array.isArray(server.args) ? server.args.map(String) : [],
        env: server.env,
        cwd: server.cwd,
        prefix: server.prefix,
        approval: server.approval,
        concurrencySafe: server.concurrencySafe,
        timeoutMs: server.timeoutMs,
      };
    }),
  };
}

export interface McpConnection {
  server: string;
  client: McpClient;
  registration?: McpRegistration;
}

export interface ConnectResult {
  connections: McpConnection[];
  dispose: () => void;
}

export async function connectMcpServers(
  config: McpConfigFile,
  registry: ToolRegistry,
  log: (message: string) => void,
  options: { cwd?: string } = {},
): Promise<ConnectResult> {
  const connections: McpConnection[] = [];

  for (const server of config.servers) {
    const transport = server.type === 'http'
      ? new HttpTransport({
          url: server.url!,
          headers: server.headers,
          timeoutMs: server.timeoutMs,
        })
      : new StdioTransport({
          command: server.command!,
          args: server.args,
          env: server.env,
          cwd: server.cwd ?? options.cwd,
        });
    const client = new McpClient(server.name, transport);

    try {
      await client.initialize();
      const registration = await registerMcpTools(registry, client, {
        server: server.name,
        prefix: server.prefix,
        requiresApproval: server.approval ?? true,
        concurrencySafe: server.concurrencySafe ?? false,
        timeoutMs: server.timeoutMs,
      });
      connections.push({ server: server.name, client, registration });
      log(
        `[mcp] ${server.name} 已连接：${registration.tools.length} 个工具` +
          (client.serverInfo.name ? `（${client.serverInfo.name} ${client.serverInfo.version ?? ''}）` : ''),
      );

      client.onClose((reason) => {
        registration.dispose();
        log(`[mcp] ${server.name} 断开：${reason}；已移除 ${registration.tools.length} 个工具`);
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`[mcp] ${server.name} 连接失败：${message}`);
      client.close();
    }
  }

  return {
    connections,
    dispose: () => {
      for (const connection of connections) connection.client.close();
    },
  };
}

