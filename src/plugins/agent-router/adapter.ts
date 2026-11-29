/**
 * Agent Router：把 Codex / Claude Code / 自定义 CLI 作为外部 agent 接到 harness。
 *
 * 两种用法：
 * - 标准/PTC 会话：整段会话交给外部 agent，harness 只做 UI/历史/审批；
 * - 长程节点：node.role.backend 指定外部 CLI，harness 保留计划、验收、账本。
 *
 * 安全：外部进程默认允许宿主网络（它要访问自己的 API），但每次启动前由调用方审批；
 * read-only/写工作区仍沿用 profile.sandbox 的既有审批。
 */

import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { LlmAdapter, LlmRequest, StreamChunk } from '../../kernel/events.ts';
import { HarnessError } from '../../kernel/ids.ts';

export interface BackendConfig {
  title?: string;
  kind?: 'cli';
  command: string;
  args: string[];
  timeoutMs?: number;
  output?: 'text' | 'codex-jsonl' | 'claude-jsonl' | 'qwen-jsonl' | 'doubao-jsonl';
  /** 外部 CLI 需要宿主网络；每次启动前审批 */
  network?: 'host';
  env?: Record<string, string>;
}

export interface BackendsFile {
  version: 1;
  backends: Record<string, BackendConfig>;
}

export interface BackendInfo {
  id: string;
  title: string;
  command: string;
  output: BackendConfig['output'];
  network: BackendConfig['network'];
  available: boolean;
}

export interface AgentRouterOptions {
  /** 测试注入：替代 child_process.spawn */
  spawn?: typeof spawn;
  /** 测试注入：PATH 查找用 */
  pathEnv?: string;
  /** 使用已发现的配置，避免重复探测 */
  backends?: Record<string, BackendConfig>;
}

export function backendsPath(cwd: string): string {
  return join(cwd, '.harness', 'agent-backends.json');
}

/** 内置模板：PATH 里存在对应命令时自动可用；文件配置按字段覆盖 */
export const DEFAULT_BACKENDS: Record<string, BackendConfig> = {
  codex: {
    title: 'Codex CLI',
    command: 'codex',
    args: ['exec', '--json', '--skip-git-repo-check', '--cd', '{cwd}', '--sandbox', '{sandbox}', '{prompt}'],
    output: 'codex-jsonl',
    network: 'host',
    timeoutMs: 20 * 60_000,
  },
  claude: {
    title: 'Claude Code',
    command: 'claude',
    args: ['-p', '{prompt}', '--output-format', 'stream-json', '--verbose'],
    output: 'claude-jsonl',
    network: 'host',
    timeoutMs: 20 * 60_000,
  },
  opencode: {
    title: 'OpenCode CLI',
    command: 'opencode',
    args: ['run', '{prompt}'],
    output: 'text',
    network: 'host',
    timeoutMs: 20 * 60_000,
  },
  qwen: {
    title: 'Qwen Code',
    command: 'qwen',
    args: ['--prompt', '{prompt}', '--output-format', 'stream-json'],
    output: 'qwen-jsonl',
    network: 'host',
    timeoutMs: 20 * 60_000,
  },
  doubao: {
    title: 'Doubao CLI',
    command: 'doubao',
    args: ['-C', '{cwd}', '-p', '{prompt}', '--output-format', 'stream-json'],
    output: 'doubao-jsonl',
    network: 'host',
    timeoutMs: 20 * 60_000,
  },
};

/** 命令别名：包名/安装方式不同，但仍是同一个 CLI */
const COMMAND_ALIASES: Record<string, string[]> = {
  opencode: ['opencode'],
  qwen: ['qwen', 'qwen-code'],
  doubao: ['doubao', 'doubao-cli'],
};

function normalizeBackend(id: string, input: unknown): BackendConfig {
  if (!input || typeof input !== 'object') throw new HarnessError('AGENT_BACKEND_INVALID', `后端 ${id} 必须是对象`);
  const raw = input as Record<string, unknown>;
  if (typeof raw.command !== 'string' || !raw.command.trim()) {
    throw new HarnessError('AGENT_BACKEND_INVALID', `后端 ${id} 缺少 command`);
  }
  if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== 'string')) {
    throw new HarnessError('AGENT_BACKEND_INVALID', `后端 ${id} 的 args 必须是字符串数组`);
  }
  const output = raw.output === 'codex-jsonl' || raw.output === 'claude-jsonl'
    || raw.output === 'qwen-jsonl' || raw.output === 'doubao-jsonl'
    ? raw.output
    : 'text';
  const timeoutMs = Number(raw.timeoutMs);
  const env: Record<string, string> = {};
  if (raw.env && typeof raw.env === 'object' && !Array.isArray(raw.env)) {
    for (const [key, value] of Object.entries(raw.env as Record<string, unknown>)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  return {
    title: typeof raw.title === 'string' ? raw.title : id,
    kind: 'cli',
    command: raw.command.trim(),
    args: raw.args as string[],
    output,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 20 * 60_000,
    network: raw.network === 'host' ? 'host' : undefined,
    env: Object.keys(env).length > 0 ? env : undefined,
  };
}

export function loadBackends(cwd: string): Record<string, BackendConfig> {
  const file = backendsPath(cwd);
  if (!existsSync(file)) return {};
  let parsed: BackendsFile;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as BackendsFile;
  } catch (error) {
    throw new HarnessError('AGENT_BACKEND_INVALID', `${file} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed?.backends || typeof parsed.backends !== 'object' || Array.isArray(parsed.backends)) {
    throw new HarnessError('AGENT_BACKEND_INVALID', `${file} 需要形如 {"backends": {...}}`);
  }
  const out: Record<string, BackendConfig> = {};
  for (const [id, value] of Object.entries(parsed.backends)) {
    if (!/^[a-z][a-z0-9._-]*$/i.test(id)) throw new HarnessError('AGENT_BACKEND_INVALID', `后端 id 不合法：${id}`);
    out[id] = normalizeBackend(id, value);
  }
  return out;
}

/** 在 PATH（或注入的 pathEnv）里找可执行文件；Windows 会尝试 PATHEXT */
export function resolveCommand(command: string, pathEnv = process.env.PATH ?? ''): string | null {
  if (!command) return null;
  if (/[\\/]/.test(command)) return existsSync(command) ? command : null;
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEnv.split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext.toLowerCase()}`);
      if (existsSync(candidate)) return candidate;
      if (process.platform === 'win32') {
        const upper = join(dir, `${command}${ext.toUpperCase()}`);
        if (existsSync(upper)) return upper;
      }
    }
  }
  return null;
}

/** Windows 上 npm 安装的 CLI 是 .cmd/.ps1，spawn 不能直接执行 */
export function spawnArgsFor(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform !== 'win32') return { command, args };
  if (/\.ps1$/i.test(command)) {
    // 不用 -File：PowerShell 会把 --output-format 当成自己的参数，
    // 导致子进程只收到 "text" 之类的残片。用 -Command + 位置参数数组。
    const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
    const commandLine = `& ${quote(command)}${args.length ? ` ${args.map(quote).join(' ')}` : ''}`;
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', commandLine],
    };
  }
  if (/\.(cmd|bat)$/i.test(command)) {
    // npm 同时生成 .ps1；优先用它，避免 cmd.exe 在含空格路径上把命令拆成两段
    const ps1 = command.replace(/\.(cmd|bat)$/i, '.ps1');
    if (existsSync(ps1)) {
      return spawnArgsFor(ps1, args);
    }
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', command, ...args],
    };
  }
  return { command, args };
}

export function discoverBackends(cwd: string, options: { pathEnv?: string } = {}): Record<string, BackendConfig> {
  const configured = loadBackends(cwd);
  const discovered: Record<string, BackendConfig> = { ...configured };
  for (const [id, template] of Object.entries(DEFAULT_BACKENDS)) {
    if (discovered[id]) continue;
    const commands = COMMAND_ALIASES[id] ?? [template.command];
    const found = commands.find((command) => resolveCommand(command, options.pathEnv));
    if (found) discovered[id] = { ...template, command: found };
  }
  return discovered;
}

export function backendInfo(id: string, backend: BackendConfig, pathEnv?: string): BackendInfo {
  return {
    id,
    title: backend.title ?? id,
    command: backend.command,
    output: backend.output ?? 'text',
    network: backend.network,
    available: resolveCommand(backend.command, pathEnv) !== null,
  };
}

interface ParsedEvent {
  text?: string;
  /** CLI 自己的思考/工具过程，壳里显示为折叠的思考卡 */
  reasoning?: string;
  /** 流式已经输出过，最终整段消息不要重复 */
  duplicate?: boolean;
}

function parseEvent(line: string, output: BackendConfig['output']): ParsedEvent {
  if (output === 'text' || output === undefined) return { text: line.endsWith('\n') ? line : `${line}\n` };
  try {
    const event = JSON.parse(line) as Record<string, any>;
    if (output === 'qwen-jsonl') {
      if (event.type === 'assistant') {
        const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
        const pieces: ParsedEvent = {};
        for (const block of blocks) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string') {
            pieces.reasoning = (pieces.reasoning ?? '') + block.thinking;
          } else if (block?.type === 'text' && typeof block.text === 'string') {
            pieces.text = (pieces.text ?? '') + block.text;
          } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
            pieces.reasoning = `${pieces.reasoning ?? ''}\n[tool] ${block.name} ${JSON.stringify(block.input ?? {})}\n`;
          }
        }
        return pieces;
      }
      const delta = event.event?.delta;
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') return { reasoning: delta.thinking };
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') return { text: delta.text };
      return {};
    }
    if (output === 'doubao-jsonl') {
      const delta = event.event?.delta;
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') return { reasoning: delta.thinking };
      if (delta?.type === 'text_delta' && typeof delta.text === 'string') return { text: delta.text };
      if (event.type === 'assistant') {
        const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
        const pieces: ParsedEvent = { duplicate: true };
        for (const block of blocks) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string') {
            pieces.reasoning = (pieces.reasoning ?? '') + block.thinking;
          } else if (block?.type === 'text' && typeof block.text === 'string') {
            pieces.text = (pieces.text ?? '') + block.text;
          } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
            pieces.reasoning = `${pieces.reasoning ?? ''}\n[tool] ${block.name} ${JSON.stringify(block.input ?? {})}\n`;
          }
        }
        return pieces;
      }
      if (event.type === 'result') {
        const content = typeof event.result?.content === 'string'
          ? event.result.content
          : (typeof event.result === 'string' ? event.result : '');
        return content ? { text: content, duplicate: true } : {};
      }
      return {};
    }
    if (output === 'claude-jsonl') {
      if (event.type === 'assistant') {
        const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
        const text = blocks
          .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
          .map((block: any) => block.text)
          .join('');
        const reasoning = blocks
          .filter((block: any) => block?.type === 'thinking' && typeof block.thinking === 'string')
          .map((block: any) => block.thinking)
          .join('');
        return { text, reasoning: reasoning || undefined };
      }
      if (event.type === 'result' && typeof event.result === 'string') return { text: event.result };
      return {};
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message' && typeof event.item.text === 'string') {
      return { text: event.item.text };
    }
    if (event.type === 'agent_message' && typeof event.message === 'string') return { text: event.message };
    if (event.type === 'response.completed' && typeof event.response?.text === 'string') return { text: event.response.text };
    const text = event.text ?? event.delta ?? event.item?.text ?? event.msg?.text ?? event.message?.content;
    return typeof text === 'string' ? { text } : {};
  } catch {
    // 非 JSON 行按原文输出
    return { text: line.endsWith('\n') ? line : `${line}\n` };
  }
}

export interface RunOptions {
  backend: string;
  prompt: string;
  cwd: string;
  sandbox?: string;
  signal?: AbortSignal;
  onText?: (text: string) => void;
  /** CLI 自己的 thinking / 工具过程 */
  onReasoning?: (text: string) => void;
  /** 宿主网络审批；network=host 时在启动前调用 */
  approveNetwork?: () => Promise<void>;
  /** 交互式：stdin 保持可写（控制台用）；默认 ignore */
  interactive?: boolean;
  /** 进程创建回调，供控制台写 stdin */
  onProcess?: (child: ChildProcess) => void;
}

export interface RunResult {
  text: string;
  exitCode: number;
  durationMs: number;
}

export class AgentRouter {
  private backends: Record<string, BackendConfig>;
  readonly cwd: string;
  private spawnImpl: typeof spawn;
  private pathEnv?: string;

  constructor(cwd: string, options: AgentRouterOptions = {}) {
    this.cwd = cwd;
    this.backends = options.backends ?? discoverBackends(cwd, { pathEnv: options.pathEnv });
    this.spawnImpl = options.spawn ?? spawn;
    this.pathEnv = options.pathEnv;
  }

  list(): BackendInfo[] {
    return Object.entries(this.backends).map(([id, backend]) => backendInfo(id, backend, this.pathEnv));
  }

  backendsConfig(): Record<string, BackendConfig> {
    return { ...this.backends };
  }

  async run(options: RunOptions): Promise<RunResult> {
    const backend = this.backends[options.backend];
    if (!backend) throw new HarnessError('AGENT_BACKEND_NOT_FOUND', `没有配置 agent 后端：${options.backend}（检查 .harness/agent-backends.json）`);
    const resolved = resolveCommand(backend.command, this.pathEnv);
    if (!resolved) {
      throw new HarnessError('AGENT_BACKEND_NOT_FOUND', `找不到可执行文件：${backend.command}（PATH 或 agent-backends.json 的 command）`);
    }
    if (backend.network === 'host') await options.approveNetwork?.();

    const args = backend.args.map((arg) => arg
      .replaceAll('{prompt}', options.prompt)
      .replaceAll('{cwd}', options.cwd)
      .replaceAll('{sandbox}', options.sandbox ?? 'read-only'));
    const started = Date.now();
    const spawnTarget = spawnArgsFor(resolved, args);

    return await new Promise<RunResult>((resolve, reject) => {
      const spawnOptions: SpawnOptions = {
        cwd: options.cwd,
        env: { ...process.env, ...(backend.env ?? {}) },
        stdio: [options.interactive ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      };
      const child = this.spawnImpl(spawnTarget.command, spawnTarget.args, spawnOptions) as ChildProcess;
      options.onProcess?.(child);
      let text = '';
      let stderr = '';
      let buffer = '';
      let sawText = false;
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        options.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve({ text, exitCode: child.exitCode ?? 0, durationMs: Date.now() - started });
      };
      const timeout = setTimeout(() => {
        child.kill();
        finish(new HarnessError('AGENT_BACKEND_TIMEOUT', `${backend.command} 超时（${backend.timeoutMs ?? 0}ms）`));
      }, backend.timeoutMs ?? 20 * 60_000);
      const onAbort = () => {
        child.kill();
        finish(new HarnessError('AGENT_BACKEND_ABORTED', '外部 agent 已取消'));
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const parsed = parseEvent(line, backend.output);
          if (parsed.reasoning) options.onReasoning?.(parsed.reasoning);
          if (parsed.text && !(parsed.duplicate && sawText)) {
            text += parsed.text;
            sawText = true;
            options.onText?.(parsed.text);
          }
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      child.on('error', (error) => finish(new HarnessError('AGENT_BACKEND_FAILED', `${backend.command} 启动失败：${error.message}`)));
      child.on('close', (code) => {
        if (buffer) {
          const parsed = parseEvent(buffer, backend.output);
          if (parsed.reasoning) options.onReasoning?.(parsed.reasoning);
          if (parsed.text && !(parsed.duplicate && sawText)) {
            text += parsed.text;
            sawText = true;
            options.onText?.(parsed.text);
          }
        }
        if (code !== 0 && !text) {
          finish(new HarnessError('AGENT_BACKEND_FAILED', `${backend.command} 退出码 ${code}：${stderr.slice(0, 500)}`));
          return;
        }
        finish();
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
  private approveNetwork?: () => Promise<void>;

  constructor(
    router: AgentRouter,
    backend: string,
    sandbox = 'read-only',
    history = 20,
    approve?: (sandbox: string) => Promise<void>,
    approveNetwork?: () => Promise<void>,
  ) {
    this.id = `agent:${backend}`;
    this.router = router;
    this.backend = backend;
    this.sandbox = sandbox;
    this.history = history;
    this.approve = approve;
    this.approveNetwork = approveNetwork;
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    if (this.sandbox !== 'read-only') await this.approve?.(this.sandbox);
    // 外部 CLI 有自己的 system prompt/工具；不要把 harness 的 system prompt 注入，
    // 否则 Codex/Doubao 等会按 harness 工具协议尝试调用并不存在的工具。
    const messages = req.messages
      .filter((message) => message.role !== 'system')
      .slice(-this.history)
      .map((message) => {
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        return `${role}: ${typeof message.content === 'string' ? message.content : ''}`;
      });
    const prompt = messages.join('\n\n');
    const queue: Array<{ kind: 'text' | 'reasoning'; delta: string }> = [];
    let finished = false;
    let failure: unknown = null;
    let wake: (() => void) | null = null;
    const notify = () => { const current = wake; wake = null; current?.(); };
    const task = this.router.run({
      backend: this.backend,
      prompt,
      cwd: this.router.cwd,
      sandbox: this.sandbox,
      signal: req.signal,
      approveNetwork: this.approveNetwork,
      onReasoning: (delta) => { queue.push({ kind: 'reasoning', delta }); notify(); },
      onText: (delta) => { queue.push({ kind: 'text', delta }); notify(); },
    }).catch((error) => { failure = error; }).finally(() => { finished = true; notify(); });
    try {
      while (!finished || queue.length > 0) {
        if (queue.length > 0) {
          const next = queue.shift()!;
          yield next.kind === 'reasoning'
            ? { kind: 'reasoning', delta: next.delta }
            : { kind: 'text', delta: next.delta };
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
