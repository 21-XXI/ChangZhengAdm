/**
 * 外部 CLI 控制台：在应用内启动 Codex/Claude 等 CLI，流式收集输出并允许停止。
 *
 * 与 AgentRouter 的区别：AgentRouter 把 CLI 当成 LLM（一轮请求/一次节点）；
 * 控制台是“壳”的前置能力，用户直接给任务、看实时输出、可随时终止。
 */

import { HarnessError } from '../../kernel/ids.ts';
import type { AgentRouter, RunResult } from './adapter.ts';

export type ConsoleStatus = 'running' | 'done' | 'error' | 'stopped';

export interface ConsoleRun {
  id: string;
  backend: string;
  prompt: string;
  sandbox: string;
  status: ConsoleStatus;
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
}

export class ExternalConsole {
  private readonly routerFor: (cwd: string) => AgentRouter;
  private readonly maxConcurrent: number;
  private readonly maxRuns: number;
  private readonly runs = new Map<string, ConsoleRun>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Map<string, Set<(event: ConsoleEvent) => void>>();
  private sequence = 0;

  constructor(options: ExternalConsoleOptions) {
    this.routerFor = options.routerFor;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxRuns = Math.max(2, options.maxRuns ?? 20);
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
    const run: ConsoleRun = {
      id,
      backend: input.backend,
      prompt: input.prompt,
      sandbox,
      status: 'running',
      text: '',
      startedAt: new Date().toISOString(),
    };
    this.runs.set(id, run);
    this.trim();
    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.emit(id, { type: 'snapshot', run: { ...run } });

    const router = this.routerFor(input.cwd ?? process.cwd());
    let result: RunResult | null = null;
    void router
      .run({
        backend: input.backend,
        prompt: input.prompt,
        cwd: input.cwd ?? process.cwd(),
        sandbox,
        signal: controller.signal,
        approveNetwork: async () => {
          if (!input.allowNetwork) {
            throw new HarnessError('EXTERNAL_AGENT_DENIED', '外部 CLI 需要联网：请在控制台勾选允许');
          }
        },
        onText: (delta) => {
          run.text += delta;
          this.emit(id, { type: 'text', text: delta });
        },
      })
      .then((value) => {
        result = value;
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
        this.emit(id, { type: 'status', run: { ...run } });
        this.emit(id, { type: 'snapshot', run: { ...run } });
      });

    return { ...run };
  }

  stop(id: string): boolean {
    const controller = this.controllers.get(id);
    if (!controller) return false;
    controller.abort();
    this.controllers.delete(id);
    const run = this.runs.get(id);
    if (run && run.status === 'running') {
      run.status = 'stopped';
      run.endedAt = new Date().toISOString();
      run.durationMs = Date.now() - Date.parse(run.startedAt);
      this.emit(id, { type: 'status', run: { ...run } });
    }
    return true;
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
