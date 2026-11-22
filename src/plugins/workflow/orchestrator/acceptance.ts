/**
 * 可执行验收：把"做完了吗"从 **LLM 判断** 变成 **脚本判定**。
 *
 * 这是省钱的关键机制：一次主观判断 ≈ 一轮 LLM（读输出、找问题、决定重跑）；
 * 一次脚本判定 ≈ 0 token，只回传几十行结构化结果。
 *
 * 判断没有消失，只是被搬到了"写脚本那一刻"——那是人（或主 agent）只判断一次的地方。
 */

import { spawn } from 'node:child_process';

export interface Expectation {
  /** 期望退出码，默认 0 */
  exitCode?: number;
  /** 标准输出+错误里必须包含的字符串 */
  contains?: string;
  /** 必须不包含的字符串（用于"没有回归"这类断言） */
  notContains?: string;
  /** 正则匹配（作用于合并输出） */
  regex?: string;
}

export type Acceptance =
  | { kind: 'cmd'; cmd: string; timeoutMs?: number; expect?: Expectation }
  | { kind: 'script'; path: string; args?: string[]; timeoutMs?: number; expect?: Expectation }
  | { kind: 'manual'; note: string };

export interface AcceptanceCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface AcceptanceResult {
  kind: Acceptance['kind'];
  passed: boolean;
  skipped?: boolean;
  /** 子进程没起来：既不是通过，也不是内容失败 */
  errored?: boolean;
  checks: AcceptanceCheck[];
  exitCode?: number | null;
  timedOut?: boolean;
  /** 合并输出的尾部（默认最多 30 行）—— 保持"轻量"是验收脚本的硬要求 */
  outputTail: string;
  outputLines: number;
  truncated: boolean;
  durationMs: number;
}

export interface RunnerOutcome {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /**
   * 子进程根本没起来（EPERM / ENOENT / EACCES …）。
   * 这类结果不能当成"验收内容失败"：断言一条都没执行过，
   * 判成失败会把"环境不允许"伪装成"代码有问题"，让人往错的方向查。
   */
  spawnError?: boolean;
}

/** 执行器 seam：默认用子进程，测试可注入假执行器 */
export interface AcceptanceRunner {
  run(argv: string[], options: { cwd: string; timeoutMs: number; signal: AbortSignal }): Promise<RunnerOutcome>;
}

export function shellArgv(command: string): string[] {
  if (process.platform === 'win32') {
    return ['pwsh', '-NoProfile', '-NonInteractive', '-Command', command];
  }
  return ['bash', '-lc', command];
}

function scriptArgv(path: string, args: string[] = []): string[] {
  if (process.platform === 'win32') {
    return ['pwsh', '-NoProfile', '-NonInteractive', '-File', path, ...args];
  }
  return ['bash', path, ...args];
}

/**
 * 把 spawn 失败翻译成人能直接行动的诊断。
 *
 * 这类错误和"验收没通过"是两码事：子进程根本没起来，断言一条都没执行过。
 * 不区分的话，报告里只剩 "spawn EPERM" —— 看不出是命令错、环境缺东西，还是被策略拦了。
 */
function describeSpawnError(err: NodeJS.ErrnoException, argv: string[]): string {
  const target = argv[0] ?? '(空)';
  switch (err.code) {
    case 'EPERM':
      return (
        `无法启动子进程 ${target}（EPERM）：这是执行环境限制，不是验收内容失败。` +
        `需要允许创建子进程，或改用 kind:'manual' 人工确认。`
      );
    case 'ENOENT':
      return `找不到可执行文件 ${target}（ENOENT）：请确认 ${target} 已安装并在 PATH 中。`;
    case 'EACCES':
      return `没有执行权限 ${target}（EACCES）：请检查文件权限。`;
    default:
      return `启动子进程 ${target} 失败（${err.code ?? 'UNKNOWN'}）：${err.message}`;
  }
}

export function createSpawnRunner(): AcceptanceRunner {
  return {
    run(argv, options) {
      return new Promise<RunnerOutcome>((resolve) => {
        const [file, ...args] = argv;
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;

        let child;
        try {
          child = spawn(file, args, { cwd: options.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
          resolve({
            exitCode: null,
            stdout: '',
            stderr: describeSpawnError(err as NodeJS.ErrnoException, argv),
            timedOut: false,
            spawnError: true,
          });
          return;
        }

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill();
        }, options.timeoutMs);

        const onAbort = () => child.kill();
        options.signal.addEventListener('abort', onAbort, { once: true });

        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < 2_000_000) stdout += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 2_000_000) stderr += chunk.toString('utf8');
        });

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal.removeEventListener('abort', onAbort);
          resolve({
            exitCode: null,
            stdout,
            stderr: `${stderr}\n${describeSpawnError(err, argv)}`,
            timedOut,
            spawnError: true,
          });
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal.removeEventListener('abort', onAbort);
          resolve({ exitCode: code, stdout, stderr, timedOut });
        });
      });
    },
  };
}

function evaluateExpectation(expect: Expectation | undefined, outcome: RunnerOutcome): AcceptanceCheck[] {
  const merged = `${outcome.stdout}\n${outcome.stderr}`;
  const expectedCode = expect?.exitCode ?? 0;
  const checks: AcceptanceCheck[] = [
    {
      name: `exit_code == ${expectedCode}`,
      ok: outcome.exitCode === expectedCode,
      detail: outcome.exitCode === expectedCode ? undefined : `实际 ${outcome.exitCode ?? 'null'}`,
    },
  ];

  if (expect?.contains !== undefined) {
    checks.push({
      name: `output contains ${JSON.stringify(expect.contains)}`,
      ok: merged.includes(expect.contains),
    });
  }
  if (expect?.notContains !== undefined) {
    checks.push({
      name: `output not contains ${JSON.stringify(expect.notContains)}`,
      ok: !merged.includes(expect.notContains),
    });
  }
  if (expect?.regex !== undefined) {
    let ok = false;
    try {
      ok = new RegExp(expect.regex).test(merged);
    } catch {
      ok = false;
    }
    checks.push({ name: `output =~ /${expect.regex}/`, ok });
  }

  if (outcome.timedOut) {
    checks.push({ name: '在超时前结束', ok: false, detail: '执行超时' });
  }

  return checks;
}

export interface EvaluateOptions {
  cwd: string;
  runner?: AcceptanceRunner;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 保留的输出行数，默认 30。验收脚本应该越跑越轻，这条是硬约束 */
  maxOutputLines?: number;
}

export async function evaluateAcceptance(
  acceptance: Acceptance,
  options: EvaluateOptions,
): Promise<AcceptanceResult> {
  const started = Date.now();

  if (acceptance.kind === 'manual') {
    return {
      kind: 'manual',
      passed: false,
      skipped: true,
      checks: [{ name: '人工确认', ok: false, detail: acceptance.note }],
      outputTail: '',
      outputLines: 0,
      truncated: false,
      durationMs: 0,
    };
  }

  const runner = options.runner ?? createSpawnRunner();
  const timeoutMs = acceptance.timeoutMs ?? options.timeoutMs ?? 120_000;
  const argv =
    acceptance.kind === 'cmd' ? shellArgv(acceptance.cmd) : scriptArgv(acceptance.path, acceptance.args);
  const signal = options.signal ?? new AbortController().signal;

  const outcome = await runner.run(argv, { cwd: options.cwd, timeoutMs, signal });
  const merged = `${outcome.stdout}\n${outcome.stderr}`.replace(/\s+$/, '');
  const allLines = merged.split('\n');
  const maxLines = options.maxOutputLines ?? 30;
  const tail = allLines.slice(-maxLines).join('\n');

  const base: Omit<AcceptanceResult, 'checks' | 'passed'> = {
    kind: acceptance.kind,
    exitCode: outcome.exitCode,
    timedOut: outcome.timedOut,
    outputTail: tail,
    outputLines: allLines.length,
    truncated: allLines.length > maxLines,
    durationMs: Date.now() - started,
  };

  // 子进程没起来：断言从未执行。报成"无法执行"，别报成"验收失败"。
  if (outcome.spawnError) {
    return {
      ...base,
      passed: false,
      errored: true,
      checks: [
        {
          name: '验收可执行',
          ok: false,
          detail: merged.trim() || `无法启动 ${argv[0] ?? '(空)'}：未拿到任何输出`,
        },
      ],
    };
  }

  const checks = evaluateExpectation(acceptance.expect, outcome);
  const passed = !outcome.timedOut && checks.every((check) => check.ok);

  return { ...base, passed, checks };
}

/** 给模型/UI 看的紧凑摘要（默认 ≤ 15 行），别把整屏日志塞回上下文 */
export function renderAcceptanceResult(result: AcceptanceResult, maxLines = 15): string {
  if (result.skipped) {
    return `验收跳过（需要人工确认）：${result.checks[0]?.detail ?? ''}`;
  }
  const head = result.errored
    ? `⚠ 验收无法执行（exit ${result.exitCode ?? 'null'}，${result.durationMs}ms）— 这不是代码问题`
    : result.passed
      ? `✓ 验收通过（exit ${result.exitCode}，${result.durationMs}ms，输出 ${result.outputLines} 行）`
      : `✗ 验收失败（exit ${result.exitCode ?? 'null'}，${result.durationMs}ms）`;
  const failed = result.checks.filter((check) => !check.ok);
  const failedLines = failed.map((check) => `  - ${check.name}${check.detail ? `：${check.detail}` : ''}`);
  const output = result.outputTail.split('\n').filter((line) => line.trim()).slice(-maxLines);
  const parts = [head];
  if (failedLines.length > 0) parts.push(result.errored ? '原因：' : '失败的检查：', ...failedLines);
  if (output.length > 0) parts.push('输出尾部：', '```', ...output, '```');
  return parts.join('\n');
}
