/**
 * MCP 客户端：只做四件事 —— 握手、列工具、调工具、处理断开。
 *
 * 超时是自己的责任：MCP 服务端是外部进程，卡死时必须让工具调用失败，
 * 不能把整个轮次挂住（与内置工具同一条纪律）。
 */

import { HarnessError } from '../../kernel/ids.ts';
import type { JsonRpcMessage, JsonRpcResponse, McpCallResult, McpTool } from './protocol.ts';
import { MCP_PROTOCOL_VERSION, flattenContent } from './protocol.ts';
import type { Transport } from './transport.ts';

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class McpClient {
  readonly serverName: string;
  protocolVersion = '';
  serverInfo: { name?: string; version?: string } = {};

  private transport: Transport;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private closedReason: string | null = null;
  private closeCallbacks = new Set<(reason: string) => void>();

  constructor(serverName: string, transport: Transport) {
    this.serverName = serverName;
    this.transport = transport;
    transport.onMessage((message) => this.handleMessage(message));
    transport.onClose((reason) => this.handleClose(reason));
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  async initialize(timeoutMs = 15_000): Promise<void> {
    const result = (await this.request(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'mini-harness', version: '0.1.0' },
      },
      timeoutMs,
    )) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } } | undefined;

    this.protocolVersion = result?.protocolVersion ?? '';
    this.serverInfo = result?.serverInfo ?? {};
    this.notify('notifications/initialized');
  }

  async listTools(timeoutMs = 15_000): Promise<McpTool[]> {
    const result = (await this.request('tools/list', {}, timeoutMs)) as { tools?: McpTool[] } | undefined;
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpCallResult> {
    const result = (await this.request('tools/call', { name, arguments: args }, timeoutMs)) as
      | { content?: unknown; isError?: boolean }
      | undefined;
    return {
      content: flattenContent(result?.content),
      isError: result?.isError === true,
      raw: result,
    };
  }

  close(): void {
    this.transport.close();
    this.handleClose('客户端主动关闭');
  }

  onClose(handler: (reason: string) => void): () => void {
    this.closeCallbacks.add(handler);
    return () => {
      this.closeCallbacks.delete(handler);
    };
  }

  private notify(method: string, params?: unknown): void {
    this.transport.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) });
  }

  private request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.closedReason !== null) {
      return Promise.reject(new HarnessError('MCP_CLOSED', `MCP 连接已关闭：${this.closedReason}`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HarnessError('MCP_TIMEOUT', `MCP 请求超时（${method}，${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.transport.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private handleMessage(raw: JsonRpcMessage): void {
    const message = raw as JsonRpcResponse & { method?: string };

    // 响应：带 id 且命中 pending
    if (typeof message.id === 'number' && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id)!;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new HarnessError('MCP_ERROR', `MCP 错误 ${message.error.code}: ${message.error.message}`, {
            code: message.error.code,
          }),
        );
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // 服务端主动请求：我们不提供 sampling/roots，直接回"方法不存在"
    if (typeof message.id === 'number' && typeof message.method === 'string') {
      this.transport.send({
        jsonrpc: '2.0',
        id: message.id,
        error: { code: -32601, message: `mini-harness 不支持客户端方法：${message.method}` },
      });
      return;
    }

    // 其余是通知（例如 tools/list_changed），M1 阶段忽略
  }

  private handleClose(reason: string): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new HarnessError('MCP_CLOSED', `MCP 连接已关闭：${reason}`));
    }
    this.pending.clear();
    for (const handler of this.closeCallbacks) handler(reason);
  }
}

