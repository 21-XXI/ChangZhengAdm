/**
 * shell 工具：执行一条命令，超时/取消可中断，输出超限自动落盘。
 *
 * 执行前会先过沙箱：`confine()` 返回的是**另一份 argv**（隔离只能在 spawn 之前施加）。
 * 沙箱不可用时直接失败，绝不静默裸跑。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import { resolveInsideWorkspace } from '../../../kernel/path.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';
import type { ConfineRequest, ConfineResult, Enforcement, SandboxPolicy, SandboxWorld } from '../sandbox/types.ts';

const MAX_OUTPUT_CHARS = 30_000;
const HEAD_CHARS = 2_000;

export interface SandboxLike {
  world(): Promise<SandboxWorld>;
  confine(request: ConfineRequest): Promise<ConfineResult>;
}

/**
 * Shell 工具：不暴露方言，实际解释器由沙箱世界决定。
 * 这样工具名和模型 schema 只有一份，避免 pwsh/bash 两套工具漂移。
 */
export interface ShellToolOptions {
  sandbox?: SandboxLike;
  policy?: SandboxPolicy;
  /** 测试 seam：默认走子进程；测试可注入假执行器 */
  exec?: ShellExec;
}

export interface ShellExec {
  (argv: string[], opts: { cwd: string; signal: AbortSignal; timeoutMs: number }): Promise<ExecOutcome>;
}

interface Candidate {
  argv: string[];
  label: string;
}

/** danger-full-access 是直通主机，不是 WSL：shell 方言也跟着回到 host */
export function shellWorld(policy: SandboxPolicy, sandboxWorld: SandboxWorld): SandboxWorld {
  return policy.mode === 'danger-full-access' ? 'host' : sandboxWorld;
}

/** 不同"世界"用不同解释器：host 用本机 shell，linux 用 POSIX bash */
export function candidateArgvs(command: string, world: SandboxWorld): Candidate[] {
  if (world === 'linux') {
    return [{ argv: ['bash', '-lc', command], label: 'bash' }];
  }
  if (process.platform === 'win32') {
    return [
      { argv: ['pwsh', '-NoProfile', '-NonInteractive', '-Command', command], label: 'pwsh' },
      { argv: ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', command], label: 'powershell' },
    ];
  }
  return [{ argv: ['bash', '-lc', command], label: 'bash' }];
}

export interface ExecOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  signal: NodeJS.Signals | null;
}

function clip(text: string): { text: string; truncated: boolean; original: number } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false, original: text.length };
  const tail = MAX_OUTPUT_CHARS - HEAD_CHARS;
  return {
    text: `${text.slice(0, HEAD_CHARS)}\n…（中间省略 ${text.length - MAX_OUTPUT_CHARS} 字符）…\n${text.slice(-tail)}`,
    truncated: true,
    original: text.length,
  };
}

function execArgv(argv: string[], opts: { cwd: string; signal: AbortSignal; timeoutMs: number }): Promise<ExecOutcome> {
  return new Promise((resolve, reject) => {
    const [file, ...args] = argv;
    const child = spawn(file, args, {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer =
      opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, opts.timeoutMs)
        : null;

    const onAbort = () => child.kill();
    opts.signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS * 4) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS * 4) stderr += chunk.toString('utf8');
    });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err.code === 'ENOENT') reject(new HarnessError('SHELL_NOT_FOUND', `找不到可执行文件：${file}`));
      else reject(err);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, timedOut, signal });
    });
  });
}

export function createShellTool(options: ShellToolOptions = {}): ToolDef<{ command: string; timeout_ms?: number; cwd?: string }> {
  const exec = options.exec ?? execArgv;
  return defineTool<{ command: string; timeout_ms?: number; cwd?: string }>({
    name: 'shell',
    description:
      '在工作目录内执行一条 shell 命令并返回退出码与输出。实际解释器由沙箱世界决定：' +
      'WSL/Linux 用 bash，Windows host 用 pwsh。执行前会经过沙箱，可能被拒绝；' +
      '长输出会被截断并把全文写入 .harness/spill/。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令行' },
        timeout_ms: { type: 'number', description: '超时毫秒数，默认 120000' },
        cwd: { type: 'string', description: '相对工作目录的执行目录，默认工作目录根' },
      },
      required: ['command'],
    },
    isConcurrencySafe: () => false,
    requiresApproval: true,
    timeoutMs: 900_000,
    async run(args, ctx) {
      const cwd = args.cwd ? resolveInsideWorkspace(ctx.cwd, args.cwd) : ctx.cwd;
      const timeoutMs = args.timeout_ms ?? 120_000;
      const policy: SandboxPolicy = {
        ...(options.policy ?? { mode: 'workspace-write', workspaceRoot: ctx.cwd }),
        workspaceRoot: ctx.cwd,
      };
      // danger-full-access 是直通主机，不是 WSL：shell 方言也跟着回到 host
      const world: SandboxWorld = shellWorld(
        policy,
        options.sandbox ? await options.sandbox.world() : 'host',
      );

      let outcome: ExecOutcome | null = null;
      let lastError: unknown = null;
      let sandboxInfo: { backend: string; enforcement: Enforcement; notes?: string } = {
        backend: 'none',
        enforcement: 'none',
      };

      for (const candidate of candidateArgvs(args.command, world)) {
        let argv = candidate.argv;
        if (options.sandbox) {
          try {
            const confined = await options.sandbox.confine({ argv: candidate.argv, cwd, policy });
            argv = confined.argv;
            sandboxInfo = { backend: confined.backend, enforcement: confined.enforcement, notes: confined.notes };
          } catch (err) {
            // 无可用后端：workspace-write 经逐次审批后允许裸跑；read-only 仍拒绝（无法保证不写）
            if (err instanceof HarnessError && err.code === 'SANDBOX_UNAVAILABLE' && policy.mode !== 'read-only') {
              sandboxInfo = {
                backend: 'none',
                enforcement: 'none',
                notes: '没有可用的沙箱后端：经用户逐次批准后裸跑',
              };
              argv = candidate.argv;
            } else {
              throw err;
            }
          }
        }
        try {
          outcome = await exec(argv, { cwd, signal: ctx.signal, timeoutMs });
          break;
        } catch (err) {
          lastError = err;
          if (!(err instanceof HarnessError) || err.code !== 'SHELL_NOT_FOUND') throw err;
        }
      }
      if (!outcome) throw lastError ?? new HarnessError('SHELL_NOT_FOUND', '没有可用的 shell');

      if (outcome.timedOut) throw new HarnessError('TOOL_TIMEOUT', `命令超时（${timeoutMs}ms）`);
      if (ctx.signal.aborted) throw new HarnessError('ABORTED', '命令被取消');

      const out = clip(outcome.stdout);
      const err = clip(outcome.stderr);
      let spillPath: string | undefined;
      const needsSpill = out.truncated || err.truncated;
      if (needsSpill) {
        const spillDir = join(ctx.cwd, '.harness', 'spill');
        mkdirSync(spillDir, { recursive: true });
        spillPath = join(spillDir, `${ctx.callId}.log`);
        writeFileSync(
          spillPath,
          `$ ${args.command}\n\n--- stdout ---\n${outcome.stdout}\n\n--- stderr ---\n${outcome.stderr}\n`,
          'utf8',
        );
      }

      return {
        exitCode: outcome.code,
        stdout: out.text,
        stderr: err.text,
        truncated: needsSpill,
        spillPath,
        cwd,
        sandbox: { ...sandboxInfo, mode: policy.mode },
      };
    },
    render(_args, value) {
      const v = value as {
        exitCode: number | null;
        stdout: string;
        stderr: string;
        truncated: boolean;
        spillPath?: string;
        sandbox: { mode: string; backend: string; enforcement: Enforcement; notes?: string };
      };
      const parts = [`exit_code: ${v.exitCode ?? 'null'}`];
      if (v.stdout.trim()) parts.push(`stdout:\n${v.stdout.trimEnd()}`);
      if (v.stderr.trim()) parts.push(`stderr:\n${v.stderr.trimEnd()}`);
      if (v.truncated && v.spillPath) parts.push(`（输出已截断，全文见 ${v.spillPath}）`);
      const sandbox = v.sandbox;
      if (sandbox.backend !== 'none' || sandbox.notes) {
        const flag = sandbox.enforcement === 'full' ? 'full' : sandbox.enforcement === 'partial' ? 'partial（限制不完整）' : 'none（无隔离）';
        parts.push(`（沙箱：${sandbox.backend} · ${sandbox.mode} · enforcement=${flag}${sandbox.notes ? ` · ${sandbox.notes}` : ''}）`);
      }
      return parts.join('\n');
    },
  });
}

