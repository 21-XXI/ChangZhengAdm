import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildTools, findProfile, loadProfiles, TOOL_IDS } from '../src/plugins/core/presets/profile.ts';
import { HarnessError } from '../src/kernel/ids.ts';
import type { FsScope } from '../src/kernel/scope.ts';
import { assertScope, checkScope } from '../src/kernel/scope.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';
import { probeProject, renderProjectEnv } from '../src/plugins/core/environment/probe.ts';
import { createFileTools } from '../src/plugins/core/tools/files.ts';
import { candidateArgvs, createShellTool, shellWorld } from '../src/plugins/core/shell/shell.ts';

const root = join(process.cwd(), '.harness', 'test-profile');
mkdirSync(root, { recursive: true });

function context(cwd: string): ToolContext {
  return { signal: new AbortController().signal, sessionId: 's', cwd, callId: 'c' };
}

/* --------------------------------- scope --------------------------------- */

test('scope：deny 优先、空数组即拒绝、glob 匹配', () => {
  const scope: FsScope = { read: ['src/**'], write: ['src/**'], deny: ['**/.env', '**/.git/**'] };

  assert.equal(checkScope(scope, 'src/a.ts', 'read').allowed, true);
  assert.equal(checkScope(scope, 'package.json', 'read').allowed, false);
  assert.equal(checkScope(scope, 'src/.env', 'read').allowed, false, 'deny 优先于 allow');
  assert.equal(checkScope(scope, 'src/deep/x.ts', 'write').allowed, true);

  assert.equal(checkScope({ read: [], write: [] }, 'anything', 'read').allowed, false, '空数组 = 拒绝，不是不限制');
  assert.throws(
    () => assertScope(scope, 'package.json', 'read'),
    (err: unknown) => err instanceof HarnessError && err.code === 'FS_SCOPE_DENIED',
  );
});

test('scope 落到文件工具：越界读、越界写都被拒，范围内可以写', async () => {
  const dir = mkdtempSync(join(root, 'scope-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"x"}', 'utf8');

  const { readTool, writeTool } = createFileTools({
    scope: { read: ['src/**'], write: ['src/**'] },
  });

  const readDenied = await runTool(
    readTool,
    { callId: 'c1', name: 'read', arguments: JSON.stringify({ path: 'package.json' }) },
    context(dir),
  );
  assert.equal(readDenied.isError, true);
  assert.match(readDenied.content, /FS_SCOPE_DENIED/);

  const writeDenied = await runTool(
    writeTool,
    { callId: 'c2', name: 'write', arguments: JSON.stringify({ path: 'outside.ts', content: 'x' }) },
    context(dir),
  );
  assert.equal(writeDenied.isError, true);
  assert.match(writeDenied.content, /FS_SCOPE_DENIED/);

  const writeOk = await runTool(
    writeTool,
    { callId: 'c3', name: 'write', arguments: JSON.stringify({ path: 'src/ok.ts', content: 'export {}' }) },
    context(dir),
  );
  assert.equal(writeOk.isError, false);
});

/* --------------------------------- probe --------------------------------- */

test('探测：从锁文件和 package.json 得到事实，不 spawn', async () => {
  const dir = mkdtempSync(join(root, 'probe-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run', build: 'tsc' } }), 'utf8');
  writeFileSync(join(dir, 'tsconfig.json'), '{}', 'utf8');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '', 'utf8');

  const env = await probeProject({
    cwd: dir,
    platform: 'win32',
    commandExists: async (command) => command === 'pwsh',
  });

  assert.equal(env.shell.kind, 'pwsh');
  assert.equal(env.packageManager, 'pnpm');
  assert.equal(env.testCommand, 'pnpm test');
  assert.equal(env.buildCommand, 'pnpm run build');
  assert.ok(env.languages.includes('typescript'));
  assert.equal(env.inGit, false);

  const rendered = renderProjectEnv(env);
  assert.match(rendered, /项目环境/);
  assert.match(rendered, /pnpm/);
  assert.match(rendered, /由你判断/, '必须写明"工具选择由模型判断"，不能替它决定');
});

test('探测：什么都没有时如实报告 unknown，不留空', async () => {
  const dir = mkdtempSync(join(root, 'empty-'));
  const env = await probeProject({ cwd: dir, platform: 'linux', commandExists: async () => false });
  assert.equal(env.shell.kind, 'unknown');
  assert.equal(env.packageManager, undefined);
  assert.ok(env.probes.some((probe) => probe.name === 'shell' && probe.ok === false));
});

/* -------------------------------- profile -------------------------------- */

function writeProfiles(content: unknown): string {
  const dir = mkdtempSync(join(root, 'profile-'));
  const path = join(dir, 'profiles.json');
  writeFileSync(path, JSON.stringify(content), 'utf8');
  return path;
}

test('profile：加载与校验', () => {
  const path = writeProfiles({
    profiles: [
      {
        id: 'impl',
        name: '实现',
        role: 'implement',
        model: { provider: 'deepseek', model: 'deepseek-chat' },
        tools: { include: ['read', 'write'] },
        scope: { read: ['**'], write: ['src/**'] },
      },
    ],
  });
  const profiles = loadProfiles(path);
  assert.equal(profiles.length, 1);
  assert.equal(findProfile(profiles, 'impl').name, '实现');
  assert.throws(
    () => findProfile(profiles, 'nope'),
    (err: unknown) => err instanceof HarnessError && err.code === 'PROFILE_NOT_FOUND',
  );

  const bad = writeProfiles({
    profiles: [
      {
        id: 'bad',
        name: 'bad',
        role: 'x',
        model: { provider: 'p', model: 'm' },
        tools: { include: ['telepathy'] },
        scope: { read: ['**'], write: [] },
      },
    ],
  });
  assert.throws(
    () => loadProfiles(bad),
    (err: unknown) => err instanceof HarnessError && err.code === 'PROFILE_INVALID',
  );
});

test('buildTools：只暴露菜单里的工具，一个 profile 只给一个 shell 变体', () => {
  const base = {
    name: 'n',
    role: 'r',
    model: { provider: 'p', model: 'm' },
    scope: { read: ['**'], write: ['**'] },
  };

  const tools = buildTools({
    ...base,
    id: 'a',
    tools: { include: ['read', 'grep', 'shell', 'todo'] },
  } as any);
  // 菜单 id 'todo' 对应的模型可见工具名是 todo_write
  assert.deepEqual(tools.map((tool) => tool.name), ['read', 'grep', 'shell', 'todo_write']);

  const both = buildTools({
    ...base,
    id: 'b',
    tools: { include: ['shell', 'read'] },
  } as any);
  assert.deepEqual(both.map((tool) => tool.name), ['shell', 'read']);
});

/* --------------------------------- shell --------------------------------- */

test('shell 方言：由沙箱世界决定，工具名固定 shell', () => {
  assert.equal(candidateArgvs('ls', 'host')[0].argv[0], process.platform === 'win32' ? 'pwsh' : 'bash');
  assert.equal(candidateArgvs('ls', 'linux')[0].argv[0], 'bash');
  assert.equal(candidateArgvs('ls', 'host').length, process.platform === 'win32' ? 2 : 1);

  assert.equal(createShellTool({}).name, 'shell');

  // danger-full-access = 直通主机：shell 回到 host（Windows 上就是 pwsh）
  assert.equal(shellWorld({ mode: 'danger-full-access', workspaceRoot: 'x' }, 'linux'), 'host');
  assert.equal(shellWorld({ mode: 'workspace-write', workspaceRoot: 'x' }, 'linux'), 'linux');
});

test('TOOL_IDS 与实现保持同步（新增工具时这里会提醒）', () => {
  assert.deepEqual(TOOL_IDS, ['read', 'write', 'edit', 'glob', 'grep', 'shell', 'todo', 'exports', 'ptc']);
});

