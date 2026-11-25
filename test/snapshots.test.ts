import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SnapshotStore } from '../src/kernel/snapshots.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { createFileTools } from '../src/plugins/core/tools/files.ts';

const root = join(process.cwd(), '.harness', 'test-snapshots');
mkdirSync(root, { recursive: true });

function tempDir(): string {
  return mkdtempSync(join(root, 'snap-'));
}

function context(cwd: string): ToolContext {
  return { signal: new AbortController().signal, sessionId: 'sess_snap', cwd, callId: 'call_snap' };
}

function call(name: string, args: Record<string, unknown>) {
  return { callId: `call_${name}`, name, arguments: JSON.stringify(args) };
}

test('快照：已有文件可恢复；原本不存在则恢复为删除', () => {
  const dir = tempDir();
  const target = join(dir, 'a.txt');
  writeFileSync(target, 'old', 'utf8');
  const store = new SnapshotStore({ workspace: dir });

  const first = store.capture('s1', target, 'old');
  writeFileSync(target, 'new', 'utf8');
  assert.equal(store.before(first.id), 'old');
  assert.equal(store.current(first.id), 'new');
  store.restore(first.id);
  assert.equal(readFileSync(target, 'utf8'), 'old');

  const missing = join(dir, 'b.txt');
  const second = store.capture('s1', missing, null);
  writeFileSync(missing, 'created', 'utf8');
  assert.equal(store.before(second.id), null);
  assert.equal(store.current(second.id), 'created');
  store.restore(second.id);
  assert.throws(() => readFileSync(missing, 'utf8'), /ENOENT/);
  assert.equal(store.list('s1').length, 2);
});

test('快照：越界路径直接拒绝', () => {
  const dir = tempDir();
  const store = new SnapshotStore({ workspace: dir });
  assert.throws(() => store.capture('s1', join(dir, '..', 'outside.txt'), null), /越界/);
});

test('文件工具：write / edit / apply_patch 都会先落快照并可回滚', async () => {
  const dir = tempDir();
  const tools = createFileTools({ scope: { read: ['**'], write: ['**'] } });
  const ctx = context(dir);
  const store = new SnapshotStore({ workspace: dir });

  await runTool(tools.writeTool, call('write', { path: 'a.txt', content: 'v1' }), ctx);
  assert.equal(store.list(ctx.sessionId).length, 1, 'write 应先快照（新建文件记 null）');
  await runTool(tools.writeTool, call('write', { path: 'a.txt', content: 'v2' }), ctx);
  const afterWrite = store.list(ctx.sessionId);
  assert.equal(afterWrite.length, 2);
  store.restore(afterWrite[0].id);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'v1', '恢复最近快照应回到 v1');

  await runTool(tools.editTool, call('edit', { path: 'a.txt', old_string: 'v1', new_string: 'v3' }), ctx);
  const afterEdit = store.list(ctx.sessionId);
  assert.equal(afterEdit.length, 3);

  writeFileSync(join(dir, 'b.txt'), 'b1', 'utf8');
  await runTool(
    tools.applyPatchTool,
    call('apply_patch', {
      edits: [
        { path: 'a.txt', old_string: 'v3', new_string: 'v4' },
        { path: 'b.txt', old_string: 'b1', new_string: 'b2' },
      ],
    }),
    ctx,
  );
  const all = store.list(ctx.sessionId);
  assert.equal(all.length, 5, 'apply_patch 每个被改文件各一条快照');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'v4');
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'b2');
});
