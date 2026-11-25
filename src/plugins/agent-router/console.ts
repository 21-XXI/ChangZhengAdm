/**
 * 外部 CLI 控制台：在应用内启动 Codex/Claude 等 CLI，流式收集输出并允许停止。
 *
 * 与 AgentRouter 的区别：AgentRouter 把 CLI 当成 LLM（一轮请求/一次节点）；
 * 控制台是“壳”的前置能力，用户直接给任务、看实时输出、可随时终止。
 */

import { HarnessError } from '../../kernel/ids.ts';
import type { ChildProcess } from 'node:child_process';
import type { AgentRouter } from './adapter.ts';

export type ConsoleStatus = 'running' | 'done' | 'error' | 'stopped';

export interface ConsoleRun {
  id: string;
  backend: string;
  prompt: string;
  sandbox: string;
  status: ConsoleStatus;
  interactive: boolean;
  stdinOpen: boolean;
  text: string;
  error?: string;
  exitCode?: number;
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
}

export interface ConsoleStartInput {
  backend: string;
  prompt: string;
  cwd?: string;
  sandbox?: string;
  /** 允许外部 CLI 使用宿主网络（Web 没有逐次弹窗通道时由用户勾选） */
  allowNetwork?: boolean;
  /** 允许写工作区 */
  allowWrite?: boolean;
  /** 保持 stdin 可写（交互式 CLI） */
  interactive?: boolean;
}

export interface ConsoleEvent {
  type: 'snapshot' | 'text' | 'status';
  run?: ConsoleRun;
  text?: string;
}

export interface ExternalConsoleOptions {
  /** 按 cwd 取 AgentRouter（便于测试注入） */
  routerFor: (cwd: string) => AgentRouter;
  maxConcurrent?: number;
  maxRuns?: number;
  /** 单个运行保留的文本上限（字符），防止长时间输出吃内存 */
  maxTextChars?: number;
}

/** 去掉常见 ANSI 控制序列，Web 的 <pre> 不解析终端颜色 */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '');
}

export class ExternalConsole {
  private readonly routerFor: (cwd: string) => AgentRouter;
  private readonly maxConcurrent: number;
  private readonly maxRuns: number;
  private readonly maxTextChars: number;
  private readonly runs = new Map<string, ConsoleRun>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly processes = new Map<string, ChildProcess>();
  private readonly listeners = new Map<string, Set<(event: ConsoleEvent) => void>>();
  private sequence = 0;

  constructor(options: ExternalConsoleOptions) {
    this.routerFor = options.routerFor;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxRuns = Math.max(2, options.maxRuns ?? 20);
    this.maxTextChars = Math.max(10_000, options.maxTextChars ?? 1_000_000);
  }

  list(): ConsoleRun[] {
    return [...this.runs.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  }

  snapshot(id: string): ConsoleRun | null {
    const run = this.runs.get(id);
    return run ? { ...run } : null;
  }

  start(input: ConsoleStartInput): ConsoleRun {
    if (!input.backend.trim()) throw new HarnessError('CONSOLE_INVALID', '需要 backend');
    if (!input.prompt.trim()) throw new HarnessError('CONSOLE_INVALID', '需要 prompt');
    const running = [...this.runs.values()].filter((run) => run.status === 'running').length;
    if (running >= this.maxConcurrent) {
      throw new HarnessError('CONSOLE_BUSY', `外部 CLI 并发已满（${this.maxConcurrent}）`);
    }
    const id = `ext_${Date.now().toString(36)}_${(this.sequence++).toString(36)}`;
    const sandbox = input.allowWrite ? 'workspace-write' : 'read-only';
    const interactive = input.interactive === true;
    const run: ConsoleRun = {
      id,
      backend: input.backend,
      prompt: input.prompt,
      sandbox,
      status: 'running',
      interactive,
      stdinOpen: interactive,
      text: '',
      startedAt: new Date().toISOString(),
    };
    this.runs.set(id, run);
    this.trim();
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.emit(id, { type: 'snapshot', run: { ...run } });

    const router = this.routerFor(input.cwd ?? process.cwd());
    void router
      .run({
        backend: input.backend,
        prompt: input.prompt,
        cwd: input.cwd ?? process.cwd(),
        sandbox,
        signal: controller.signal,
        interactive,
        onProcess: (child) => {
          this.processes.set(id, child);
          child.once('close', () => this.processes.delete(id));
        },
        approveNetwork: async () => {
          if (!input.allowNetwork) {
            throw new HarnessError('EXTERNAL_AGENT_DENIED', '外部 CLI 需要联网：请在控制台勾选允许');
          }
        },
        onText: (delta) => {
          const clean = stripAnsi(delta);
          if (!clean) return;
          run.text += clean;
          if (run.text.length > this.maxTextChars) {
            run.text = `…（输出已截断）\n${run.text.slice(run.text.length - this.maxTextChars)}`;
          }
          this.emit(id, { type: 'text', text: clean });
        },
      })
      .then((value) => {
        run.status = controller.signal.aborted ? 'stopped' : 'done';
        run.exitCode = value.exitCode;
      })
      .catch((error) => {
        if (controller.signal.aborted) {
          run.status = 'stopped';
        } else {
          run.status = 'error';
          run.error = error instanceof Error ? error.message : String(error);
        }
      })
      .finally(() => {
        run.endedAt = new Date().toISOString();
        run.durationMs = Date.now() - Date.parse(run.startedAt);
        this.controllers.delete(id);
        this.processes.delete(id);
        run.stdinOpen = false;
        this.emit(id, { type: 'status', run: { ...run } });
        this.emit(id, { type: 'snapshot', run: { ...run } });
      });

    return { ...run };
  }

  stop(id: string): boolean {
    const controller = this.controllers.get(id);
    if (!controller) return false;
    const run = this.runs.get(id);
    if (run) {
      run.stdinOpen = false;
      this.processes.get(id)?.stdin?.end();
    }
    controller.abort();
    this.controllers.delete(id);
    if (run && run.status === 'running') {
      run.status = 'stopped';
      run.endedAt = new Date().toISOString();
      run.durationMs = Date.now() - Date.parse(run.startedAt);
      this.emit(id, { type: 'status', run: { ...run } });
    }
    return true;
  }

  /** 向交互式 CLI 写 stdin；非交互式/已关闭时明确报错 */
  input(id: string, text: string): void {
    const run = this.runs.get(id);
    if (!run) throw new HarnessError('CONSOLE_NOT_FOUND', `没有这个控制台运行：${id}`);
    if (!run.interactive) throw new HarnessError('CONSOLE_NOT_INTERACTIVE', '这个运行没有开启交互式 stdin');
    if (!run.stdinOpen || run.status !== 'running') throw new HarnessError('CONSOLE_STDIN_CLOSED', 'stdin 已关闭');
    const child = this.processes.get(id);
    if (!child?.stdin) throw new HarnessError('CONSOLE_STDIN_MISSING', '外部进程没有 stdin');
    child.stdin.write(text.endsWith('\n') ? text : `${text}\n`);
  }

  /** 关闭 stdin（例如发送 EOF），进程仍可继续输出 */
  closeInput(id: string): void {
    const run = this.runs.get(id);
    if (!run) throw new HarnessError('CONSOLE_NOT_FOUND', `没有这个控制台运行：${id}`);
    run.stdinOpen = false;
    this.processes.get(id)?.stdin?.end();
  }

  subscribe(id: string, listener: (event: ConsoleEvent) => void): () => void {
    const run = this.snapshot(id);
    if (!run) throw new HarnessError('CONSOLE_NOT_FOUND', `没有这个控制台运行：${id}`);
    listener({ type: 'snapshot', run });
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private emit(id: string, event: ConsoleEvent): void {
    const set = this.listeners.get(id);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // 单个订阅者失败不影响其他
      }
    }
  }

  private trim(): void {
    if (this.runs.size <= this.maxRuns) return;
    const finished = [...this.runs.values()].filter((run) => run.status !== 'running');
    for (const run of finished.slice(0, this.runs.size - this.maxRuns)) {
      this.runs.delete(run.id);
    }
  }
}
