/**
 * MCP 的 JSON-RPC 2.0 词汇表。
 *
 * MCP 走 stdio 时用**换行分隔**的 JSON（不是 LSP 的 Content-Length 头），
 * 这个细节错了会表现为"服务端启动了但永远不应答"。
 */

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: JsonRpcError;
  /** 服务端主动发起的请求（sampling/roots）也走这个形状 */
  method?: string;
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpCallResult {
  content: string;
  isError: boolean;
  raw: unknown;
}

export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** 把 MCP 的 content 数组压成一段文本；非文本内容明确标注，而不是静默丢弃。 */
export function flattenContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as { type?: string; text?: string; mimeType?: string; uri?: string };
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'image') {
      parts.push(`[图片内容 ${block.mimeType ?? ''}]`);
    } else if (block.type === 'resource') {
      parts.push(`[资源 ${block.uri ?? ''}]`);
    } else {
      parts.push(`[${block.type ?? 'unknown'} 内容]`);
    }
  }
  return parts.join('\n');
}
