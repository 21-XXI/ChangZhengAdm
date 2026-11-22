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
