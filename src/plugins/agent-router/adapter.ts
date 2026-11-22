import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LlmAdapter, LlmRequest, StreamChunk } from '../../kernel/events.ts';
import { HarnessError } from '../../kernel/ids.ts';

export interface BackendConfig {
  kind?: 'cli';
  command: string;
  args: string[];
  timeoutMs?: number;
  output?: 'text' | 'codex-jsonl';
}

export interface BackendsFile {
  version: 1;
  backends: Record<string, BackendConfig>;
}

export function backendsPath(cwd: string): string {
  return join(cwd, '.harness', 'agent-backends.json');
}

export function loadBackends(cwd: string): Record<string, BackendConfig> {
  const file = backendsPath(cwd);
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as BackendsFile;
  if (!parsed?.backends || typeof parsed.backends !== 'object') {
    throw new HarnessError('AGENT_BACKEND_INVALID', `${file} 需要形如 {"backends": {...}}`);
  }
  return parsed.backends;
}

export interface RunOptions {
  backend: string;
  prompt: string;
  cwd: string;
  sandbox?: string;
  signal?: AbortSignal;
  onText?: (text: string) => void;
}

function extractText(line: string, output: BackendConfig['output']): string {
  if (output !== 'codex-jsonl') return line.endsWith('\n') ? line : `${line}\n`;
  try {
    const event = JSON.parse(line) as Record<string, any>;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      return event.item.text;
    }
    if (event.type === 'agent_message' && typeof event.message === 'string') return event.message;
    if (event.type === 'response.completed' && typeof event.response?.text === 'string') return event.response.text;
    const text = event.text ?? event.delta ?? event.item?.text ?? event.msg?.text ?? event.message?.content;
    if (typeof text === 'string') return text;
    if (event.type === 'item.completed' && typeof event.item?.text === 'string') return event.item.text;
  } catch {
    // 非 JSON 行按原文输出
  }
  return '';
}

export class AgentRouter {
  private backends: Record<string, BackendConfig>;
  private cwd: string;

  constructor(cwd: string) {
    this.cwd = cwd;
    this.backends = loadBackends(cwd);
  }

  list(): Array<{ id: string; command: string }> {
    return Object.entries(this.backends).map(([id, backend]) => ({ id, command: backend.command }));
  }

  async run(options: RunOptions): Promise<{ text: string; exitCode: number; durationMs: number }> {
    const backend = this.backends[options.backend];
    if (!backend) throw new HarnessError('AGENT_BACKEND_NOT_FOUND', `没有配置 agent 后端：${options.backend}`);
    const args = backend.args.map((arg) => arg
      .replaceAll('{prompt}', options.prompt)
      .replaceAll('{cwd}', options.cwd)
      .replaceAll('{sandbox}', options.sandbox ?? 'read-only'));
    const started = Date.now();
    return await new Promise((resolve, reject) => {
      const child = spawn(backend.command, args, {
        cwd: options.cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let text = '';
      let stderr = '';
      let buffer = '';
      const timeout = setTimeout(() => child.kill(), backend.timeoutMs ?? 20 * 60_000);
      const onAbort = () => child.kill();
      options.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const delta = extractText(line, backend.output);
          if (delta) { text += delta; options.onText?.(delta); }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', (error) => {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', onAbort);
        reject(new HarnessError('AGENT_BACKEND_FAILED', `${backend.command} 启动失败：${error.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', onAbort);
        if (buffer) {
          const delta = extractText(buffer, backend.output);
          if (delta) { text += delta; options.onText?.(delta); }
        }
        if (code !== 0 && !text) {
          reject(new HarnessError('AGENT_BACKEND_FAILED', `${backend.command} 退出码 ${code}：${stderr.slice(0, 500)}`));
          return;
        }
        resolve({ text, exitCode: code ?? 0, durationMs: Date.now() - started });
      });
    });
  }
}

export class ExternalLlmAdapter implements LlmAdapter {
  readonly id: string;
  private router: AgentRouter;
  private backend: string;
  private sandbox: string;
  private history: number;
  private approve?: (sandbox: string) => Promise<void>;

  constructor(router: AgentRouter, backend: string, sandbox = 'read-only', history = 20, approve?: (sandbox: string) => Promise<void>) {
    this.id = `agent:${backend}`;
    this.router = router;
    this.backend = backend;
    this.sandbox = sandbox;
    this.history = history;
    this.approve = approve;
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    if (this.sandbox !== 'read-only') await this.approve?.(this.sandbox);
    const messages = req.messages.slice(-this.history).map((message) => {
      const role = message.role === 'assistant' ? 'assistant' : message.role === 'system' ? 'system' : 'user';
      return `${role}: ${typeof message.content === 'string' ? message.content : ''}`;
    });
    const prompt = `${messages.join('\n\n')}\n\nuser: 请执行上面的任务。`;
    const queue: string[] = [];
    let finished = false;
    let failure: unknown = null;
    let wake: (() => void) | null = null;
    const notify = () => { const current = wake; wake = null; current?.(); };
    const task = this.router.run({
      backend: this.backend,
      prompt,
      cwd: process.cwd(),
      sandbox: this.sandbox,
      signal: req.signal,
      onText: (delta) => { queue.push(delta); notify(); },
    }).catch((error) => { failure = error; }).finally(() => { finished = true; notify(); });
    try {
      while (!finished || queue.length > 0) {
        if (queue.length > 0) {
          yield { kind: 'text', delta: queue.shift()! };
          continue;
        }
        await new Promise<void>((resolve) => { wake = resolve; });
      }
      await task;
      if (failure) throw failure;
      yield { kind: 'finish', reason: 'stop' };
    } catch (error) {
      yield {
        kind: 'finish',
        reason: 'error',
        error: { code: 'AGENT_BACKEND_FAILED', message: error instanceof Error ? error.message : String(error) },
      };
    }
  }
}
