import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { globToRegExp, globTool, grepTool } from '../src/plugins/core/tools/search.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';

const root = join(process.cwd(), '.harness', 'test-search');
mkdirSync(root, { recursive: true });

function makeTree(): string {
  const dir = mkdtempSync(join(root, 'tree-'));
  mkdirSync(join(dir, 'src', 'core'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'src', 'core', 'a.ts'), 'export const alpha = 1;\n// TODO: refactor\n');
  writeFileSync(join(dir, 'src', 'b.ts'), 'export const beta = 2;\n');
  writeFileSync(join(dir, 'README.md'), '# demo\nTODO: write docs\n');
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'TODO ignore me\n');
  writeFileSync(join(dir, 'binary.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  return dir;
}

function context(cwd: string): ToolContext {
  return { signal: new AbortController().signal, sessionId: 'sess', cwd, callId: 'call' };
}

test('glob 模式：** 跨目录、* 不跨目录、支持 {a,b}', () => {
  assert.ok(globToRegExp('**/*.ts').test('a.ts'));
  assert.ok(globToRegExp('**/*.ts').test('src/kernel/a.ts'));
  assert.ok(!globToRegExp('*.ts').test('src/b.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/b.ts'));
  assert.ok(globToRegExp('*.{ts,md}').test('README.md'));
  assert.ok(!globToRegExp('*.{ts,md}').test('a.json'));
});

test('glob 工具：只走工作区、忽略 node_modules、按相对路径返回', async () => {
  const dir = makeTree();
  const result = (await runTool(globTool, {
    callId: 'c1',
    name: 'glob',
    arguments: JSON.stringify({ pattern: '**/*.ts' }, null, 0),
  }, context(dir))) as { isError: boolean; content: string };

  assert.equal(result.isError, false);
  assert.match(result.content, /src\/core\/a\.ts/);
  assert.match(result.content, /src\/b\.ts/);
  assert.ok(!result.content.includes('node_modules'));
  assert.ok(!result.content.includes('.harness'));
});

test('grep 工具：跳过二进制与被忽略目录，输出 文件:行号', async () => {
  const dir = makeTree();
  const result = await runTool(grepTool, {
    callId: 'c2',
    name: 'grep',
    arguments: JSON.stringify({ pattern: 'TODO' }),
  }, context(dir));

  assert.equal(result.isError, false);
  assert.match(result.content, /src\/core\/a\.ts:2:/);
  assert.match(result.content, /README\.md:2:/);
  assert.ok(!result.content.includes('node_modules'));
  assert.ok(!result.content.includes('binary.bin'));
});

test('grep 上限与非法正则', async () => {
  const dir = makeTree();
  const limited = await runTool(grepTool, {
    callId: 'c3',
    name: 'grep',
    arguments: JSON.stringify({ pattern: 'TODO', max_matches: 1 }),
  }, context(dir));
  assert.equal(limited.isError, false);
  assert.match(limited.content, /已截断/);

  const broken = await runTool(grepTool, {
    callId: 'c4',
    name: 'grep',
    arguments: JSON.stringify({ pattern: '([' }),
  }, context(dir));
  assert.equal(broken.isError, true);
  assert.match(broken.content, /INVALID_REGEX/);
});

test('grep 带 path 限定范围时，返回的仍是工作区相对路径', async () => {
  const dir = makeTree();
  const result = await runTool(grepTool, {
    callId: 'c6',
    name: 'grep',
    arguments: JSON.stringify({ pattern: 'TODO', path: 'src' }),
  }, context(dir));

  assert.equal(result.isError, false);
  // 缩到 src 下搜，但路径基准仍是工作区，否则模型会按错误路径去 read
  assert.match(result.content, /src\/core\/a\.ts:2:/);
  assert.ok(!result.content.includes('README.md'));
});

test('搜索工具不能越出工作区', async () => {
  const dir = makeTree();
  const escaped = await runTool(globTool, {
    callId: 'c5',
    name: 'glob',
    arguments: JSON.stringify({ pattern: '**/*', path: '../../' }),
  }, context(dir));
  assert.equal(escaped.isError, true);
  assert.match(escaped.content, /PATH_OUTSIDE_WORKSPACE/);
});

