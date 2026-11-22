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

test('bwrap：先把根只读挂上，再 bind 可写目录，最后 -- 分隔', () => {
  const argv = buildBwrapArgv({
    argv: ['bash', '-lc', 'echo hi'],
    cwd: '/work/proj',
    policy: write,
  });
  const roBindIndex = argv.indexOf('--ro-bind');
  const bindIndex = argv.indexOf('--bind');
  assert.ok(roBindIndex > 0 && bindIndex > roBindIndex, '可写 bind 必须覆盖在只读根之后');
  assert.equal(argv[argv.indexOf('--ro-bind') + 1], '/');
  assert.deepEqual(argv.slice(-4), ['--', 'bash', '-lc', 'echo hi']);
  assert.ok(argv.includes('--unshare-pid'));
  assert.ok(argv.includes('--die-with-parent'));
});

test('bwrap：read-only 不加任何可写 bind', () => {
  const argv = buildBwrapArgv({ argv: ['bash', '-lc', 'ls'], cwd: '/work/proj', policy: readOnly });
  assert.ok(!argv.includes('--bind'));
  assert.ok(argv.includes('--ro-bind'));
});

test('seatbelt：默认拒绝，再按 subpath 白名单放开写', () => {
  const profile = buildSeatbeltProfile(write);
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(deny file-write\*\)/);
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

test('linux + bwrap：enforcement 报 full', async () => {
  const manager = new SandboxManager({ env: env('linux', { bwrap: true }) });
  const result = await manager.confine({ argv: ['bash', '-lc', 'ls'], cwd: '/work', policy: write });
  assert.equal(result.backend, 'bwrap');
  assert.equal(result.enforcement, 'full');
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

test('沙箱不可用时 shell 直接失败，绝不裸跑', async () => {
  const refusing = {
    async world() {
      return 'host' as const;
    },
    async confine() {
      throw new HarnessError('SANDBOX_UNAVAILABLE', '没有可用的沙箱后端（未安装 WSL）');
    },
  };
  const tool = createShellTool({ sandbox: refusing, policy: write });
  const result = await runTool(
    tool,
    { callId: 'c1', name: 'shell', arguments: JSON.stringify({ command: 'echo hi' }) },
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /SANDBOX_UNAVAILABLE/);
  // 关键：没有任何输出，说明根本没 spawn
  assert.ok(!result.content.includes('stdout'));
});

