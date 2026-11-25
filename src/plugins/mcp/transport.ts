/**
 * 传输层 seam：MCP 只依赖这个接口，因此可以用假服务端把协议层测透，
 * 不必真的拉起子进程。
 */

import { spawn } from 'node:child_process';
import type { JsonRpcMessage } from './protocol.ts';

export interface Transport {
  send(message: JsonRpcMessage): void;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  onClose(handler: (reason: string) => void): void;
  close(): void;
}

export interface HttpTransportOptions {
  /** MCP streamable HTTP 端点，例如 https://host/mcp */
  url: string;
  headers?: Record<string, string>;
  /** 单次 POST 的超时，默认 120s（工具调用可能很慢） */
  timeoutMs?: number;
}

/**
 * MCP streamable HTTP：每次 JSON-RPC 消息一个 POST。
 * 服务端可以用 application/json 回，也可以回 text/event-stream（SSE 帧）。
 * 会话 id 通过 Mcp-Session-Id 响应头下发，后续请求带回。
 */
export class HttpTransport implements Transport {
  private options: HttpTransportOptions;
  private sessionId: string | null = null;
  private messageHandler: ((message: JsonRpcMessage) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private closed = false;
  private active = new Set<AbortController>();

  constructor(options: HttpTransportOptions) {
    if (!/^https?:\/\//i.test(options.url)) {
      throw new Error(`MCP HTTP 地址必须是 http(s)：${options.url}`);
    }
    this.options = options;
  }

  send(message: JsonRpcMessage): void {
    if (this.closed) return;
    void this.post(message);
  }

  private async post(message: JsonRpcMessage): Promise<void> {
    const controller = new AbortController();
    this.active.add(controller);
    const timeoutMs = this.options.timeoutMs ?? 120_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(this.options.headers ?? {}),
      };
      if (this.sessionId) headers['mcp-session-id'] = this.sessionId;

      const response = await fetch(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal: controller.signal,
      });
      const session = response.headers.get('mcp-session-id');
      if (session) this.sessionId = session;
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
      }
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream')) {
        await this.consumeSse(response);
      } else if (contentType.includes('application/json')) {
        const text = await response.text();
        if (text.trim()) {
          try {
            this.messageHandler?.(JSON.parse(text) as JsonRpcMessage);
          } catch {
            throw new Error('HTTP 响应不是合法 JSON');
          }
        }
      }
      // 202 / 空响应：通知类消息（notifications/*）本来就不需要回包
    } catch (error) {
      if (this.closed) return;
      const messageText = error instanceof Error ? error.message : String(error);
      this.fail(`HTTP 传输失败：${messageText}`);
    } finally {
      clearTimeout(timer);
      this.active.delete(controller);
    }
  }

  private async consumeSse(response: Response): Promise<void> {
    const reader = response.body?.getReader();
    if (!reader) return;
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let separator = buffer.indexOf('\n\n');
        while (separator !== -1) {
          const frame = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          separator = buffer.indexOf('\n\n');
          for (const line of frame.split('\n')) {
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            try {
              this.messageHandler?.(JSON.parse(payload) as JsonRpcMessage);
            } catch {
              // 非 JSON 帧（心跳/日志）忽略
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.closed = true;
    for (const controller of this.active) controller.abort();
    this.active.clear();
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.active) controller.abort();
    this.active.clear();
    this.closeHandler?.(reason);
  }
}

export interface StdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 保留最后若干行 stderr，用于启动失败时给出可读原因 */
  stderrLines?: number;
}

export class StdioTransport implements Transport {
  private child: ReturnType<typeof spawn>;
  private buffer = '';
  private messageHandler: ((message: JsonRpcMessage) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private stderr: string[] = [];
  private maxStderrLines: number;
  private closed = false;

  constructor(options: StdioTransportOptions) {
    this.maxStderrLines = options.stderrLines ?? 20;
    this.child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8');
      let newline = this.buffer.indexOf('\n');
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        newline = this.buffer.indexOf('\n');
        if (!line) continue;
        try {
          this.messageHandler?.(JSON.parse(line) as JsonRpcMessage);
        } catch {
          // 非 JSON 输出（有些服务端会先打日志）直接忽略
        }
      }
    });

    this.child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        this.stderr.push(line);
        if (this.stderr.length > this.maxStderrLines) this.stderr.shift();
      }
    });

    this.child.on('error', (err) => {
      this.stderr.push(String(err));
      this.fail(`启动失败：${err.message}`);
    });
    this.child.on('exit', (code) => {
      this.fail(`进程退出（code=${code}）${this.stderrTail()}`);
    });
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.(reason);
  }

  private stderrTail(): string {
    if (this.stderr.length === 0) return '';
    return `\n${this.stderr.slice(-5).join('\n')}`;
  }

  send(message: JsonRpcMessage): void {
    if (this.closed) return;
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch (err) {
      this.fail(`写入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.closed = true;
    try {
      this.child.kill();
    } catch {
      // 已经死了
    }
  }
}
