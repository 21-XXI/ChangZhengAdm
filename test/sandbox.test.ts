import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessError } from '../src/kernel/ids.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';
import {
  buildBwrapArgv,
  buildSeatbeltArgv,
  buildSeatbeltProfile,
  buildWslArgv,
  toWslPath,
} from '../src/plugins/core/sandbox/backends.ts';
import { SandboxManager } from '../src/plugins/core/sandbox/manager.ts';
import type { SandboxEnvironment, SandboxPolicy } from '../src/plugins/core/sandbox/types.ts';
import { createFileTools } from '../src/plugins/core/tools/files.ts';
import { createShellTool } from '../src/plugins/core/shell/shell.ts';

const root = join(process.cwd(), '.harness', 'test-sandbox');
mkdirSync(root, { recursive: true });

const workspace = 'C:\\work\\proj';
const readOnly: SandboxPolicy = { mode: 'read-only', workspaceRoot: workspace };
const write: SandboxPolicy = { mode: 'workspace-write', workspaceRoot: workspace };

function context(cwd = join(root, 'ws')): ToolContext {
  mkdirSync(cwd, { recursive: true });
  return { signal: new AbortController().signal, sessionId: 's', cwd, callId: 'c' };
}

function env(platform: NodeJS.Platform, available: Record<string, boolean>): SandboxEnvironment {
  return {
    platform,
    async commandExists(command) {
      return available[command] === true;
    },
  };
}

test('bwrap：只挂系统目录与工作区，默认断网，工作区可写', () => {
  const argv = buildBwrapArgv({
    argv: ['bash', '-lc', 'echo hi'],
    cwd: '/work/proj',
    policy: write,
  });
  assert.ok(argv.includes('--unshare-net'), '默认必须断网');
  assert.ok(argv.includes('--die-with-parent'));
  assert.ok(argv.includes('--unshare-pid'));
  assert.ok(!argv.includes('--ro-bind') || argv[argv.indexOf('--ro-bind') + 1] !== '/', '不能再把整个根挂进来');

  const firstRo = argv.indexOf('--ro-bind');
  assert.equal(argv[firstRo + 1], '/usr');
  const bind = argv.indexOf('--bind');
  const lastRo = argv.lastIndexOf('--ro-bind');
  assert.ok(bind > lastRo, '可写 bind 必须在所有只读挂载之后');
  assert.deepEqual(argv.slice(-4), ['--', 'bash', '-lc', 'echo hi']);
});

test('bwrap：network=host 时不加 unshare-net', () => {
  const argv = buildBwrapArgv({
    argv: ['bash', '-lc', 'curl example.com'],
    cwd: '/work/proj',
    policy: { ...write, network: 'host' },
  });
  assert.ok(!argv.includes('--unshare-net'));
});

test('bwrap：read-only 不加任何可写 bind', () => {
  const argv = buildBwrapArgv({ argv: ['bash', '-lc', 'ls'], cwd: '/work/proj', policy: readOnly });
  assert.ok(!argv.includes('--bind'));
  assert.ok(argv.includes('--ro-bind'));
});

test('seatbelt：默认拒绝，写与网络都要显式规则', () => {
  const profile = buildSeatbeltProfile(write);
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(deny file-write\*\)/);
  assert.match(profile, /\(deny network\*\)/);
  assert.ok(
    profile.includes('(allow file-write* (subpath "C:\\work\\proj"))'),
    `白名单应精确指向工作区，实际：\n${profile}`,
  );

  const roProfile = buildSeatbeltProfile(readOnly);
  assert.ok(!roProfile.includes('allow file-write* (subpath'));

  const argv = buildSeatbeltArgv({ argv: ['bash', '-lc', 'ls'], cwd: '/work/proj', policy: write });
  assert.equal(argv[0], 'sandbox-exec');
  assert.equal(argv[1], '-p');
  assert.deepEqual(argv.slice(-4), ['--', 'bash', '-lc', 'ls']);
});

test('WSL 路径转换与 argv', () => {
  assert.equal(toWslPath('C:\\Users\\Administrator\\proj'), '/mnt/c/Users/Administrator/proj');
  assert.equal(toWslPath('D:/work'), '/mnt/d/work');

  const withDistro = buildWslArgv(
    { argv: ['bash', '-lc', 'ls'], cwd: 'C:\\work', policy: write },
    'Ubuntu-24.04',
  );
  assert.deepEqual(withDistro.slice(0, 2), ['wsl.exe', '-d']);
  assert.ok(withDistro.includes('--cd'));
  assert.ok(withDistro.includes('/mnt/c/work'));
  assert.ok(withDistro.includes('--'));

  const withoutDistro = buildWslArgv({ argv: ['bash', '-lc', 'ls'], cwd: 'C:\\work', policy: write });
  assert.ok(!withoutDistro.includes('-d'));
});

test('选后端：按平台与可用性，结果缓存', async () => {
  let probes = 0;
  const winEnv: SandboxEnvironment = {
    platform: 'win32',
    async commandExists(command) {
      probes++;
      return command === 'wsl.exe';
    },
  };
  const manager = new SandboxManager({ env: winEnv });
  const status = await manager.status();
  assert.equal(status.backend, 'wsl');
  assert.equal(status.world, 'linux');
  assert.deepEqual(status.capabilities, { read: false, write: false, network: false }, 'WSL 只有部分隔离');
  assert.equal(await manager.world(), 'linux');

  const afterFirst = probes;
  await manager.status();
  assert.equal(probes, afterFirst, '探测结果应被缓存');
});

test('没有可用后端：workspace-write 直接拒绝，danger-full-access 才放行', async () => {
  const manager = new SandboxManager({ env: env('win32', {}) });

  await assert.rejects(
    () => manager.confine({ argv: ['bash', '-lc', 'ls'], cwd: 'C:\\work', policy: write }),
    (err: unknown) => err instanceof HarnessError && err.code === 'SANDBOX_UNAVAILABLE',
  );

  const escaped = await manager.confine({
    argv: ['bash', '-lc', 'ls'],
    cwd: 'C:\\work',
    policy: { mode: 'danger-full-access', workspaceRoot: workspace },
  });
  assert.equal(escaped.enforcement, 'none');
  assert.equal(escaped.backend, 'passthrough');
});

test('linux + bwrap：enforcement 报 full，能力矩阵三项齐全', async () => {
  const manager = new SandboxManager({ env: env('linux', { bwrap: true }) });
  const result = await manager.confine({ argv: ['bash', '-lc', 'ls'], cwd: '/work', policy: write });
  assert.equal(result.backend, 'bwrap');
  assert.equal(result.enforcement, 'full');
  const status = await manager.status();
  assert.deepEqual(status.capabilities, { read: true, write: true, network: true });
});

test('read-only 模式下文件工具拒绝写入', async () => {
  const dir = mkdtempSync(join(root, 'ro-'));
  const { writeTool, editTool } = createFileTools({ readOnly: true });

  const wrote = await runTool(
    writeTool,
    { callId: 'c1', name: 'write', arguments: JSON.stringify({ path: 'a.txt', content: 'x' }) },
    context(dir),
  );
  assert.equal(wrote.isError, true);
  assert.match(wrote.content, /SANDBOX_READ_ONLY/);
  assert.equal(existsSync(join(dir, 'a.txt')), false);

  const edited = await runTool(
    editTool,
    {
      callId: 'c2',
      name: 'edit',
      arguments: JSON.stringify({ path: 'a.txt', old_string: 'a', new_string: 'b' }),
    },
    context(dir),
  );
  assert.equal(edited.isError, true);
  assert.match(edited.content, /SANDBOX_READ_ONLY/);
});

test('沙箱不可用：workspace-write 允许裸跑并在结果里标注；read-only 仍拒绝', async () => {
  const refusing = {
    async world() {
      return 'host' as const;
    },
    async confine() {
      throw new HarnessError('SANDBOX_UNAVAILABLE', '没有可用的沙箱后端（未安装 WSL）');
    },
  };
  const calls: string[][] = [];
  const tool = createShellTool({
    sandbox: refusing,
    policy: write,
    exec: async (argv) => {
      calls.push(argv);
      return { code: 0, stdout: `ran ${argv.join(' ')}`, stderr: '', timedOut: false, signal: null };
    },
  });
  const result = await runTool(
    tool,
    { callId: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'echo hi' }) },
    context(),
  );
  assert.equal(result.isError, false, '经审批后应允许裸跑');
  assert.equal(calls.length, 1, '应真的执行一次');
  assert.match(result.content, /enforcement=none|无隔离/);
  assert.match(result.content, /逐次批准后裸跑/);

  const readOnlyTool = createShellTool({ sandbox: refusing, policy: readOnly });
  const denied = await runTool(
    readOnlyTool,
    { callId: 'c2', name: 'shell', arguments: JSON.stringify({ command: 'echo hi' }) },
    context(),
  );
  assert.equal(denied.isError, true, 'read-only 下无隔离不能执行');
  assert.match(denied.content, /SANDBOX_UNAVAILABLE/);
  assert.ok(!denied.content.includes('stdout'));
});

