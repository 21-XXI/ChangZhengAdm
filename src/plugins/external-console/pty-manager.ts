/**
 * PTY 终端管理器：外部 CLI 在伪终端里运行，支持 stdin、窗口尺寸和终止。
 *
 * 以可启停的用户插件形式接入（external-console）；node-pty 是可选运行时依赖，
 * 加载失败不会拖垮主程序。测试通过注入 spawnPty 避免依赖原生模块。
 */

import { HarnessError } from '../../kernel/ids.ts';
import { resolveCommand, spawnArgsFor } from '../agent-router/adapter.ts';
import type { BackendConfig } from '../agent-router/adapter.ts';

export type PtyStatus = 'running' | 'exited' | 'error';

export interface PtyRun {
  id: string;
  backend: string;
  prompt: string;
  status: PtyStatus;
  /** 原始 ANSI 输出，供 xterm 渲染 */
  output: string;
  /** 清洗后的纯文本，供回退面板 */
  text: string;
  exitCode?: number;
  error?: string;
  cols: number;
  rows: number;
  startedAt: string;
  endedAt?: string;
}

export interface PtyProcess {
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface PtyManagerOptions {
  resolveBackend: (id: string) => BackendConfig | null;
  spawnPty: (file: string, args: string[], options: PtySpawnOptions) => PtyProcess;
  cwd?: string;
  maxConcurrent?: number;
  maxRuns?: number;
  maxTextChars?: number;
}

export interface PtyStartInput {
  backend: string;
  prompt: string;
  allowNetwork?: boolean;
  allowWrite?: boolean;
  confirm?: boolean;
  cols?: number;
  rows?: number;
}

export interface PtyEvent {
  type: 'snapshot' | 'data' | 'status';
  run?: PtyRun;
  data?: string;
  text?: string;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[()][A-Za-z0-9]/g, '');
}

export class PtyManager {
  private readonly resolveBackend: PtyManagerOptions['resolveBackend'];
  private readonly spawnPty: PtyManagerOptions['spawnPty'];
  private readonly cwd: string;
  private readonly maxConcurrent: number;
  private readonly maxRuns: number;
  private readonly maxTextChars: number;
  private readonly runs = new Map<string, PtyRun>();
  private readonly processes = new Map<string, PtyProcess>();
  private readonly listeners = new Map<string, Set<(event: PtyEvent) => void>>();
  private sequence = 0;

  constructor(options: PtyManagerOptions) {
    this.resolveBackend = options.resolveBackend;
    this.spawnPty = options.spawnPty;
    this.cwd = options.cwd ?? process.cwd();
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 2);
    this.maxRuns = Math.max(2, options.maxRuns ?? 10);
    this.maxTextChars = Math.max(10_000, options.maxTextChars ?? 1_000_000);
  }

  list(): PtyRun[] {
    return [...this.runs.values()].sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  }

  snapshot(id: string): PtyRun | null {
    const run = this.runs.get(id);
    return run ? { ...run } : null;
  }

  start(input: PtyStartInput): PtyRun {
    if (input.confirm !== true) throw new HarnessError('PTY_CONFIRM_REQUIRED', '启动外部终端需要逐次确认');
    if (!input.backend.trim()) throw new HarnessError('PTY_INVALID', '需要 backend');
    if ([...this.runs.values()].filter((run) => run.status === 'running').length >= this.maxConcurrent) {
      throw new HarnessError('PTY_BUSY', `PTY 并发已满（${this.maxConcurrent}）`);
    }
    const backend = this.resolveBackend(input.backend);
    if (!backend) throw new HarnessError('AGENT_BACKEND_NOT_FOUND', `没有配置 agent 后端：${input.backend}`);
    if (backend.network === 'host' && input.allowNetwork !== true) {
      throw new HarnessError('EXTERNAL_AGENT_DENIED', '外部终端需要联网：请确认允许联网');
    }
    const sandbox = input.allowWrite === true ? 'workspace-write' : 'read-only';
    const id = `pty_${Date.now().toString(36)}_${(this.sequence++).toString(36)}`;
    const cols = Math.max(20, Math.min(300, input.cols ?? 120));
    const rows = Math.max(5, Math.min(120, input.rows ?? 30));
    const run: PtyRun = {
      id,
      backend: input.backend,
      prompt: input.prompt,
      status: 'running',
      output: '',
      text: '',
      cols,
      rows,
      startedAt: new Date().toISOString(),
    };
    const args = backend.args.map((arg) => arg
      .replaceAll('{prompt}', input.prompt)
      .replaceAll('{cwd}', this.cwd)
      .replaceAll('{sandbox}', sandbox));
    let child: PtyProcess;
    try {
      // npm 的 .cmd/.ps1 不能直接交给 CreateProcess；先解析绝对路径并选 shim
      const resolved = resolveCommand(backend.command);
      const target = resolved ? spawnArgsFor(resolved, args) : { command: backend.command, args };
      child = this.spawnPty(target.command, target.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: this.cwd,
        env: { ...process.env, ...(backend.env ?? {}), TERM: 'xterm-256color' },
      });
    } catch (error) {
      throw new HarnessError('PTY_SPAWN_FAILED', error instanceof Error ? error.message : String(error));
    }
    this.runs.set(id, run);
    this.processes.set(id, child);
    this.trim();
    this.emit(id, { type: 'snapshot', run: { ...run } });
    child.onData((data) => {
      const clean = stripAnsi(data);
      run.output += data;
      if (run.output.length > this.maxTextChars) {
        run.output = `…（输出已截断）\n${run.output.slice(run.output.length - this.maxTextChars)}`;
      }
      if (clean) {
        run.text += clean;
        if (run.text.length > this.maxTextChars) {
          run.text = `…（输出已截断）\n${run.text.slice(run.text.length - this.maxTextChars)}`;
        }
      }
      this.emit(id, { type: 'data', data, text: clean });
    });
    child.onExit(({ exitCode }) => {
      run.status = exitCode === 0 ? 'exited' : 'error';
      run.exitCode = exitCode;
      if (exitCode !== 0) run.error = `退出码 ${exitCode}`;
      run.endedAt = new Date().toISOString();
      this.processes.delete(id);
      this.emit(id, { type: 'status', run: { ...run } });
      this.emit(id, { type: 'snapshot', run: { ...run } });
    });
    return { ...run };
  }

  input(id: string, data: string): void {
    const run = this.runs.get(id);
    if (!run) throw new HarnessError('PTY_NOT_FOUND', `没有这个 PTY：${id}`);
    if (run.status !== 'running') throw new HarnessError('PTY_EXITED', 'PTY 已结束');
    this.processes.get(id)?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const run = this.runs.get(id);
    if (!run) throw new HarnessError('PTY_NOT_FOUND', `没有这个 PTY：${id}`);
    const nextCols = Math.max(20, Math.min(300, cols));
    const nextRows = Math.max(5, Math.min(120, rows));
    run.cols = nextCols;
    run.rows = nextRows;
    this.processes.get(id)?.resize(nextCols, nextRows);
  }

  stop(id: string): boolean {
    const child = this.processes.get(id);
    if (!child) return false;
    child.kill();
    const run = this.runs.get(id);
    if (run && run.status === 'running') {
      run.status = 'exited';
      run.endedAt = new Date().toISOString();
      this.emit(id, { type: 'status', run: { ...run } });
    }
    return true;
  }

  subscribe(id: string, listener: (event: PtyEvent) => void): () => void {
    const run = this.snapshot(id);
    if (!run) throw new HarnessError('PTY_NOT_FOUND', `没有这个 PTY：${id}`);
    listener({ type: 'snapshot', run });
    const set = this.listeners.get(id) ?? new Set();
    set.add(listener);
    this.listeners.set(id, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(id);
    };
  }

  private emit(id: string, event: PtyEvent): void {
    for (const listener of this.listeners.get(id) ?? []) {
      try {
        listener(event);
      } catch {
        // 忽略单个订阅者
      }
    }
  }

  private trim(): void {
    if (this.runs.size <= this.maxRuns) return;
    for (const run of [...this.runs.values()].filter((item) => item.status !== 'running').slice(0, this.runs.size - this.maxRuns)) {
      this.runs.delete(run.id);
    }
  }
}
