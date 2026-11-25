import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runTool } from '../src/kernel/tools/pipeline.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { createFileTools } from '../src/plugins/core/tools/files.ts';
import {
  assertPublicUrl,
  createWebFetchTool,
  createWebSearchTool,
  isPrivateAddress,
} from '../src/plugins/core/tools/web.ts';

const root = join(process.cwd(), '.harness', 'test-web-tools');
mkdirSync(root, { recursive: true });

function context(cwd: string): ToolContext {
  return { signal: new AbortController().signal, sessionId: 's', cwd, callId: 'c' };
}

function call(name: string, args: Record<string, unknown>) {
  return { callId: `call_${name}`, name, arguments: JSON.stringify(args) };
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

test('apply_patch：多文件一次改；任何一处失败则一个都不写', async () => {
  const dir = mkdtempSync(join(root, 'patch-'));
  writeFileSync(join(dir, 'a.txt'), 'foo\n', 'utf8');
  writeFileSync(join(dir, 'b.txt'), 'bar\n', 'utf8');
  const tools = createFileTools({ scope: { read: ['**'], write: ['**'] } });

  const ok = await runTool(
    tools.applyPatchTool,
    call('apply_patch', {
      edits: [
        { path: 'a.txt', old_string: 'foo', new_string: 'FOO' },
        { path: 'b.txt', old_string: 'bar', new_string: 'BAR' },
        { path: 'a.txt', old_string: 'FOO', new_string: 'FOO2' },
      ],
    }),
    context(dir),
  );
  assert.equal(ok.isError, false);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'FOO2\n', '同一文件多次修改要按顺序叠加');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'BAR\n');

  const bad = await runTool(
    tools.applyPatchTool,
    call('apply_patch', {
      edits: [
        { path: 'a.txt', old_string: 'FOO2', new_string: 'X' },
        { path: 'b.txt', old_string: 'nope', new_string: 'Y' },
      ],
    }),
    context(dir),
  );
  assert.equal(bad.isError, true);
  assert.match(bad.content, /EDIT_NO_MATCH/);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'FOO2\n', '失败时不能留下半截修改');
});

test('apply_patch：越界路径与 read-only 被拒绝', async () => {
  const dir = mkdtempSync(join(root, 'patch-scope-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'const a = 1;\n', 'utf8');

  const scoped = createFileTools({ scope: { read: ['src/**'], write: ['src/**'] } });
  const outside = await runTool(
    scoped.applyPatchTool,
    call('apply_patch', { edits: [{ path: 'package.json', old_string: 'x', new_string: 'y' }] }),
    context(dir),
  );
  assert.equal(outside.isError, true);
  assert.match(outside.content, /FS_SCOPE_DENIED/);

  const readOnly = createFileTools({ readOnly: true });
  const denied = await runTool(
    readOnly.applyPatchTool,
    call('apply_patch', { edits: [{ path: 'src/a.ts', old_string: '1', new_string: '2' }] }),
    context(dir),
  );
  assert.equal(denied.isError, true);
  assert.match(denied.content, /SANDBOX_READ_ONLY/);
});

test('地址守卫：私有网段识别 + 默认拒绝本机', async () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('10.1.2.3'), true);
  assert.equal(isPrivateAddress('172.16.0.1'), true);
  assert.equal(isPrivateAddress('192.168.1.1'), true);
  assert.equal(isPrivateAddress('169.254.1.1'), true);
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('1.1.1.1'), false);

  await assert.rejects(() => assertPublicUrl('http://127.0.0.1/x'), /禁止访问本机/);
  await assert.rejects(() => assertPublicUrl('http://localhost/x'), /禁止访问本机/);
  await assert.rejects(() => assertPublicUrl('file:///etc/passwd'), /只支持 http/);
  const allowed = await assertPublicUrl('http://127.0.0.1/x', true);
  assert.equal(allowed.pathname, '/x');
});

test('web_fetch：默认拦截本机；显式 allowPrivate 后可抓（本地测试服务）', async () => {
  const server = await listen((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello web');
  });
  const url = `http://127.0.0.1:${server.port}/`;
  try {
    const blocked = await runTool(createWebFetchTool(), call('web_fetch', { url }), context(process.cwd()));
    assert.equal(blocked.isError, true);
    assert.match(blocked.content, /URL_BLOCKED/);

    const ok = await runTool(createWebFetchTool({ allowPrivate: true }), call('web_fetch', { url }), context(process.cwd()));
    assert.equal(ok.isError, false, ok.content);
    assert.match(ok.content, /hello web/);
  } finally {
    await server.close();
  }
});

test('web_search：未配置明确报错；配置后端后解析结果', async () => {
  const missing = await runTool(createWebSearchTool({ env: {} }), call('web_search', { query: '缓存' }), context(process.cwd()));
  assert.equal(missing.isError, true);
  assert.match(missing.content, /SEARCH_UNAVAILABLE/);

  const server = await listen((req, res) => {
    const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('q');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{ title: `结果：${q}`, url: 'https://example.com/a', snippet: '摘要' }]));
  });
  try {
    const tool = createWebSearchTool({ searchUrl: `http://127.0.0.1:${server.port}/search`, allowPrivate: true });
    const result = await runTool(tool, call('web_search', { query: '缓存', limit: 3 }), context(process.cwd()));
    assert.equal(result.isError, false, result.content);
    assert.match(result.content, /结果：缓存/);
    assert.match(result.content, /摘要/);
  } finally {
    await server.close();
  }
});
