import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  AgentRouter,
  ExternalLlmAdapter,
  discoverBackends,
  resolveCommand,
  spawnArgsFor,
  type AgentRouterOptions,
  type BackendConfig,
} from '../src/plugins/agent-router/adapter.ts';

const root = join(process.cwd(), '.harness', 'test-agent-router');
mkdirSync(root, { recursive: true });

function tempDir(): string {
  return mkdtempSync(join(root, 'a-'));
}

function fakeExecutable(dir: string, name = 'fake-agent'): string {
  const file = join(dir, `${name}.exe`);
  writeFileSync(file, '', 'utf8');
  return file;
}

interface Script {
  stdout?: string;
  stderr?: string;
  code?: number;
  hang?: boolean;
}

function fakeSpawn(script: Script, onSpawn?: (command: string, args: string[]) => void) {
  return ((command: string, args: string[]) => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.exitCode = null;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        process.nextTick(() => {
          child.exitCode = 1;
          child.emit('close', 1);
        });
      }
    };
    if (script.hang) return child;
    process.nextTick(() => {
      onSpawn?.(command, args);
      if (script.stdout) child.stdout.emit('data', Buffer.from(script.stdout));
      if (script.stderr) child.stderr.emit('data', Buffer.from(script.stderr));
      child.exitCode = script.code ?? 0;
      child.emit('close', script.code ?? 0);
    });
    return child;
  }) as unknown as AgentRouterOptions['spawn'];
}

const backend: BackendConfig = {
  command: 'fake-agent',
  args: ['exec', '--cd', '{cwd}', '--sandbox', '{sandbox}', '{prompt}'],
  output: 'codex-jsonl',
  network: 'host',
  timeoutMs: 200,
};

test('PATH 发现与命令解析', () => {
  const dir = tempDir();
  fakeExecutable(dir, 'codex');
  assert.ok(resolveCommand('codex', dir));
  assert.equal(resolveCommand('missing-agent', dir), null);

  writeFileSync(
    join(dir, 'agent-backends.json'),
    JSON.stringify({ version: 1, backends: { custom: { command: 'codex', args: ['{prompt}'], output: 'text' } } }),
    'utf8',
  );
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(
    join(dir, '.harness', 'agent-backends.json'),
    JSON.stringify({ version: 1, backends: { custom: { command: 'codex', args: ['{prompt}'], output: 'text' } } }),
    'utf8',
  );
  const discovered = discoverBackends(dir, { pathEnv: dir });
  assert.equal(discovered.custom.command, 'codex');
  assert.equal(discovered.codex.title, 'Codex CLI');
});

test('Windows npm shim：含空格路径优先走 .ps1，不用 cmd 拆路径', () => {
  const dir = join(tempDir(), 'with space');
  mkdirSync(dir, { recursive: true });
  const cmd = join(dir, 'doubao.cmd');
  const ps1 = join(dir, 'doubao.ps1');
  writeFileSync(cmd, '@echo off\r\n', 'ascii');
  writeFileSync(ps1, 'param([string]$Prompt) $Prompt\r\n', 'utf8');
  const spec = spawnArgsFor(cmd, ['-p', 'hello world']);
  if (process.platform === 'win32') {
    assert.equal(spec.command, 'powershell.exe');
    const commandLine = spec.args[spec.args.length - 1];
    assert.ok(commandLine.includes(ps1), '应调用 ps1 shim');
    assert.ok(commandLine.includes("'hello world'"), '参数应作为 PowerShell 数组传入，保留空格');
  } else {
    assert.equal(spec.command, cmd);
  }
});

test('opencode/qwen/doubao 自动发现，支持 qwen-code / doubao-cli 别名', () => {
  const dir = tempDir();
  fakeExecutable(dir, 'opencode');
  fakeExecutable(dir, 'qwen-code');
  fakeExecutable(dir, 'doubao-cli');
  const discovered = discoverBackends(dir, { pathEnv: dir });
  assert.equal(discovered.opencode?.command, 'opencode');
  assert.equal(discovered.qwen?.command, 'qwen-code');
  assert.equal(discovered.doubao?.command, 'doubao-cli');
  assert.equal(discovered.doubao?.title, 'Doubao CLI');
});

test('外部 agent：doubao 后端文本输出走同一壳适配器', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: {
      doubao: {
        command: 'fake-agent',
        args: ['-p', '{prompt}'],
        output: 'text',
        network: 'host',
        timeoutMs: 200,
      },
    },
    spawn: fakeSpawn({ stdout: 'DOUBAO_OK\n', code: 0 }),
  });
  const result = await router.run({ backend: 'doubao', prompt: '你好', cwd: dir, approveNetwork: async () => {} });
  assert.equal(result.text, 'DOUBAO_OK\n');
  assert.equal(result.exitCode, 0);
});

test('外部 agent 模式：不注入 harness system prompt，使用会话 cwd', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  let seenArgs: string[] = [];
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: {
      doubao: { command: 'fake-agent', args: ['-p', '{prompt}'], output: 'text', network: 'host', timeoutMs: 200 },
    },
    spawn: fakeSpawn({ stdout: '外部模式成功\n', code: 0 }, (_command, args) => { seenArgs = args; }),
  });
  const adapter = new ExternalLlmAdapter(router, 'doubao', 'read-only', 20, async () => {}, async () => {});
  const chunks: string[] = [];
  for await (const chunk of adapter.stream({
    model: 'doubao',
    signal: new AbortController().signal,
    messages: [
      { role: 'system', content: 'HARNESS_ONLY_SYSTEM_PROMPT' },
      { role: 'user', content: '只回复四个字' },
    ],
  })) {
    if (chunk.kind === 'text') chunks.push(chunk.delta);
  }
  assert.equal(chunks.join(''), '外部模式成功\n');
  assert.deepEqual(seenArgs, ['-p', 'user: 只回复四个字']);
});

test('外部 agent 模式：解析 Qwen stream-json 的 thinking 与最终文本', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: {
      qwen: { command: 'fake-agent', args: ['--prompt', '{prompt}'], output: 'qwen-jsonl', network: 'host', timeoutMs: 200 },
    },
    spawn: fakeSpawn({
      stdout: [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '先分析需求' }] } }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '千问回答' }] } }),
        JSON.stringify({ type: 'result', result: '千问回答' }),
        '',
      ].join('\n'),
      code: 0,
    }),
  });
  const adapter = new ExternalLlmAdapter(router, 'qwen', 'read-only', 20, async () => {}, async () => {});
  const reasoning: string[] = [];
  const text: string[] = [];
  for await (const chunk of adapter.stream({
    model: 'qwen', signal: new AbortController().signal,
    messages: [{ role: 'system', content: 'HARNESS_ONLY' }, { role: 'user', content: '你好' }],
  })) {
    if (chunk.kind === 'reasoning') reasoning.push(chunk.delta);
    if (chunk.kind === 'text') text.push(chunk.delta);
  }
  assert.equal(reasoning.join(''), '先分析需求');
  assert.equal(text.join(''), '千问回答');
});

test('外部 CLI：参数占位符、网络审批、codex JSONL 解析', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  let approvals = 0;
  let seenArgs: string[] = [];
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: { fake: backend },
    spawn: fakeSpawn(
      { stdout: `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } })}\n`, code: 0 },
      (_command, args) => { seenArgs = args; },
    ),
  });
  const result = await router.run({
    backend: 'fake',
    prompt: '修复 bug',
    cwd: dir,
    sandbox: 'workspace-write',
    approveNetwork: async () => { approvals += 1; },
  });
  assert.equal(result.text, 'hello');
  assert.equal(result.exitCode, 0);
  assert.equal(approvals, 1);
  assert.deepEqual(seenArgs, ['exec', '--cd', dir, '--sandbox', 'workspace-write', '修复 bug']);
});

test('外部 CLI：claude JSONL 解析与失败退出码', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  const claudeBackend: BackendConfig = {
    command: 'fake-agent',
    args: ['-p', '{prompt}'],
    output: 'claude-jsonl',
    network: 'host',
    timeoutMs: 200,
  };
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: { claude: claudeBackend },
    spawn: fakeSpawn({
      stdout: `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'claude says hi' }] } })}\n`,
      code: 0,
    }),
  });
  const result = await router.run({ backend: 'claude', prompt: 'x', cwd: dir, approveNetwork: async () => {} });
  assert.equal(result.text, 'claude says hi');

  const failing = new AgentRouter(dir, {
    pathEnv: dir,
    backends: { claude: claudeBackend },
    spawn: fakeSpawn({ stderr: 'auth failed', code: 2 }),
  });
  await assert.rejects(
    () => failing.run({ backend: 'claude', prompt: 'x', cwd: dir, approveNetwork: async () => {} }),
    /退出码 2/,
  );
});

test('外部 CLI：交互式 stdin 以 pipe 启动并交给调用方', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  let stdio: unknown;
  let captured: any = null;
  const spawned = fakeSpawn({ stdout: 'ok\n', code: 0 }) as unknown as (command: string, args: string[], options: any) => any;
  const spawnImpl = ((command: string, args: string[], options: any) => {
    stdio = options.stdio;
    const child = spawned(command, args, options);
    child.stdin = {
      write: (text: string) => { captured = { write: text }; },
      end: () => { captured = { ...captured, end: true }; },
    };
    child.once = () => {};
    return child;
  }) as unknown as AgentRouterOptions['spawn'];
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: { fake: { ...backend, network: undefined } },
    spawn: spawnImpl,
  });
  let process: any = null;
  const result = await router.run({
    backend: 'fake',
    prompt: 'x',
    cwd: dir,
    interactive: true,
    onProcess: (child) => { process = child; },
  });
  assert.equal(result.text, 'ok\n');
  assert.equal((stdio as string[])[0], 'pipe');
  assert.ok(process?.stdin, 'onProcess 应拿到可写 stdin');
});

test('外部 CLI：超时与未知后端', async () => {
  const dir = tempDir();
  fakeExecutable(dir);
  const router = new AgentRouter(dir, {
    pathEnv: dir,
    backends: { slow: { ...backend, timeoutMs: 20 } },
    spawn: fakeSpawn({ hang: true }),
  });
  await assert.rejects(
    () => router.run({ backend: 'slow', prompt: 'x', cwd: dir, approveNetwork: async () => {} }),
    /超时/,
  );
  await assert.rejects(
    () => router.run({ backend: 'nope', prompt: 'x', cwd: dir }),
    /没有配置 agent 后端/,
  );
});
