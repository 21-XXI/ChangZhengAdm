/**
 * PTC 运行时：在一个受限的 JS 上下文里跑模型写的程序，把宿主工具绑成 `tools.*`。
 *
 * 边界说清楚（这比"沙箱"两个字重要）：
 * - 程序拿不到 `require` / `process` / `fs`，只能通过注入的 `tools` 命名空间产生副作用。
 * - `vm` 是**隔离执行上下文**，不是安全边界：它防误用（拿不到宿主全局），
 *   不防蓄意逃逸。要防蓄意逃逸得靠 OS 级沙箱，而这个 harness 的 Windows 后端
 *   本来就只有 WSL(partial)。
 * - 程序里没有 eval / new Function（`codeGeneration.strings: false`），也不给定时器。
 * - 超时是"到点就宣告失败并中止后续工具调用"，不是"杀死程序"：底层 VM 没有硬终止，
 *   这一点必须如实写在结果里（`kind: 'timeout'`），不能假装它停了。
 *
 * 失败是**结果字段**，不是异常：调用方要拿到日志和调用记录才能让模型自我修正。
 */

import { createContext, Script } from 'node:vm';

export type PtcFailureKind =
  | 'exception'
  | 'timeout'
  | 'abort'
  | 'invalid-output'
  | 'output-limit'
  | 'protocol';

export interface PtcCallRecord {
  name: string;
  ok: boolean;
  ms: number;
  /** 参数预览（截断），足够模型认出"我调的是哪个" */
  args: string;
}

export interface PtcFailure {
  kind: PtcFailureKind;
  message: string;
}

export interface PtcRunResult {
  /** 程序 `return` 的值；没返回值时缺省 */
  value?: unknown;
  /** 程序是否真的交回了值（`return undefined` 与"没写 return"在日志里有区别） */
  returned: boolean;
  logs: string[];
  calls: PtcCallRecord[];
  error?: PtcFailure;
}

export interface PtcRunOptions {
  /** 程序源码：函数体，允许顶层 await/return */
  program: string;
  /** 暴露给程序的方法表；名字必须是合法标识符 */
  bindings: Record<string, (args: unknown) => Promise<unknown>>;
  /** 命名空间全局名，默认 tools */
  namespace?: string;
  /** 经过时间预算，默认 30s，上限 120s */
  timeoutMs?: number;
  /** 单次程序最多多少次绑定调用，默认 64 */
  maxCalls?: number;
  /** 返回值序列化后的字符上限，默认 20000 */
  maxResultChars?: number;
  /** 日志字符上限，默认 8000 */
  maxLogChars?: number;
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_CALLS = 64;
const DEFAULT_MAX_RESULT_CHARS = 20_000;
const DEFAULT_MAX_LOG_CHARS = 8_000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ARG_PREVIEW_CHARS = 220;
const LINE_PREVIEW_CHARS = 500;

class PtcStop extends Error {
  kind: PtcFailureKind;
  constructor(kind: PtcFailureKind, message: string) {
    super(message);
    this.name = 'PtcStop';
    this.kind = kind;
  }
}

function preview(value: unknown, limit = ARG_PREVIEW_CHARS): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string') return String(value);
    return text.length > limit ? `${text.slice(0, limit)}…` : text;
  } catch {
    return '[无法序列化的参数]';
  }
}

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    const text = JSON.stringify(value);
    return typeof text === 'string' ? text : String(value);
  } catch {
    return '[object]';
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * 跑一段程序。
 *
 * 程序代码：`(async () => { <program> })()`，因此 `return` 是完成值，
 * 顶层 `await` 可用；没有 `tools` 之外的能力。
 */
export async function runPtcProgram(options: PtcRunOptions): Promise<PtcRunResult> {
  const logs: string[] = [];
  const calls: PtcCallRecord[] = [];
  let logChars = 0;
  const maxLogChars = options.maxLogChars ?? DEFAULT_MAX_LOG_CHARS;
  const maxCalls = Math.max(1, options.maxCalls ?? DEFAULT_MAX_CALLS);
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const timeoutMs = Math.min(
    Math.max(100, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    MAX_TIMEOUT_MS,
  );
  const namespace = options.namespace ?? 'tools';

  const pushLog = (line: string): void => {
    if (logChars >= maxLogChars) return;
    const clipped = line.length > LINE_PREVIEW_CHARS ? `${line.slice(0, LINE_PREVIEW_CHARS)}…` : line;
    const room = maxLogChars - logChars;
    const text = clipped.length > room ? `${clipped.slice(0, room)}…` : clipped;
    logs.push(text);
    logChars += text.length + 1;
  };

  const safeConsole = Object.freeze({
    log: (...args: unknown[]) => pushLog(args.map(formatLogArg).join(' ')),
    info: (...args: unknown[]) => pushLog(args.map(formatLogArg).join(' ')),
    warn: (...args: unknown[]) => pushLog(`[warn] ${args.map(formatLogArg).join(' ')}`),
    error: (...args: unknown[]) => pushLog(`[error] ${args.map(formatLogArg).join(' ')}`),
  });

  // 绑定表：null 原型，避免 __proto__ / constructor 被当成原型成员
  const toolObject: Record<string, (args?: unknown) => Promise<unknown>> = Object.create(null);
  for (const [name, call] of Object.entries(options.bindings)) {
    if (!IDENTIFIER.test(name)) {
      return {
        returned: false,
        logs,
        calls,
        error: { kind: 'protocol', message: `绑定名不是合法标识符：${name}` },
      };
    }
    toolObject[name] = async (args?: unknown) => {
      if (calls.length >= maxCalls) {
        throw new PtcStop('protocol', `超过单次程序调用上限 ${maxCalls} 次；请缩小批量或分段执行`);
      }
      const started = Date.now();
      const record: PtcCallRecord = { name, ok: false, ms: 0, args: preview(args ?? {}) };
      calls.push(record);
      try {
        const value = await call(args ?? {});
        record.ok = true;
        return value;
      } catch (err) {
        record.ms = Date.now() - started;
        throw err instanceof Error ? err : new Error(String(err));
      } finally {
        record.ms = Date.now() - started;
      }
    };
  }

  const context = createContext(
    { [namespace]: Object.freeze(toolObject), console: safeConsole },
    { name: 'ptc', codeGeneration: { strings: false, wasm: false } },
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new PtcStop('timeout', `程序超过 ${timeoutMs}ms 未完成`)), timeoutMs);
    timer.unref?.();
    if (options.signal) {
      if (options.signal.aborted) reject(new PtcStop('abort', '程序被取消'));
      options.signal.addEventListener(
        'abort',
        () => reject(new PtcStop('abort', '程序被取消')),
        { once: true },
      );
    }
  });
  // 程序先跑完时，计时器/取消信号之后的拒绝不应该变成 unhandledRejection
  void stop.catch(() => {});

  try {
    const source = `(async () => {\n${options.program}\n})()`;
    const script = new Script(source, { filename: 'ptc-program.js' });
    // 同步段也设上限：死循环不会把事件循环交给计时器，只能靠 vm 的 timeout 拦
    const running = script.runInContext(context, { timeout: timeoutMs, displayErrors: true }) as unknown;
    if (!isThenable(running)) {
      throw new PtcStop('invalid-output', '程序没有返回 Promise（这不应该发生：外层是 async 函数）');
    }
    const value = await Promise.race([running, stop]);
    return finishValue(value, logs, calls, maxResultChars);
  } catch (err) {
    return { returned: false, logs, calls, error: normalizeFailure(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function finishValue(
  value: unknown,
  logs: string[],
  calls: PtcCallRecord[],
  maxResultChars: number,
): PtcRunResult {
  if (value === undefined) return { returned: false, logs, calls };
  let serialized: string;
  try {
    const text = JSON.stringify(value);
    if (typeof text !== 'string') throw new Error('结果不是可 JSON 序列化的值');
    serialized = text;
  } catch (err) {
    return {
      returned: false,
      logs,
      calls,
      error: {
        kind: 'invalid-output',
        message: `返回值必须是无损 JSON：${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  if (serialized.length > maxResultChars) {
    return {
      returned: false,
      logs,
      calls,
      error: {
        kind: 'output-limit',
        message: `返回值序列化后 ${serialized.length} 字符，超过上限 ${maxResultChars}；请只 return 事实`,
      },
    };
  }
  return { returned: true, value: JSON.parse(serialized), logs, calls };
}

function normalizeFailure(err: unknown): PtcFailure {
  if (err instanceof PtcStop) return { kind: err.kind, message: err.message };
  if (err && typeof err === 'object') {
    const candidate = err as { name?: string; message?: string; code?: string };
    if (candidate.name === 'PtcStop') {
      return { kind: 'exception', message: candidate.message ?? '程序失败' };
    }
    if (candidate.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return { kind: 'timeout', message: candidate.message ?? '程序执行超时' };
    }
    if (candidate.name === 'AbortError') {
      return { kind: 'abort', message: candidate.message ?? '程序被取消' };
    }
    return { kind: 'exception', message: candidate.message ?? String(err) };
  }
  return { kind: 'exception', message: String(err) };
}

/** 把结果渲染成模型能读的文本（工具用；测试也直接断言它）。 */
export function renderPtcResult(result: PtcRunResult): string {
  const parts: string[] = [];
  const status = result.error
    ? `失败（${result.error.kind}）：${result.error.message}`
    : `完成 · ${result.calls.length} 次工具调用`;
  parts.push(`PTC：${status}`);
  if (result.logs.length > 0) {
    parts.push(['--- 日志 ---', ...result.logs].join('\n'));
  }
  if (result.returned) {
    parts.push(`--- 返回 ---\n${JSON.stringify(result.value, null, 2)}`);
  } else if (!result.error) {
    parts.push('--- 返回 ---\n（程序没有 return 值）');
  }
  if (result.calls.length > 0) {
    const lines = result.calls.map((call, index) => {
      const state = call.ok ? 'ok' : 'ERR';
      return `${index + 1}. ${call.name}(${call.args}) ${state} ${call.ms}ms`;
    });
    parts.push(['--- 调用 ---', ...lines].join('\n'));
  }
  return parts.join('\n\n');
}
