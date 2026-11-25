import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WorkspaceLock } from '../src/kernel/workspace-lock.ts';

const root = join(process.cwd(), '.harness', 'test-lock');
mkdirSync(root, { recursive: true });

test('工作区锁：互斥、释放后可再次获取', async () => {
  const lock = new WorkspaceLock({ dir: mkdtempSync(join(root, 'l-')) });
  const release = await lock.acquire('/work/proj');
  await assert.rejects(
    () => lock.acquire('/work/proj', { timeoutMs: 60, pollMs: 10 }),
    /工作区写锁等待超时/,
  );
  release();

  const releaseAgain = await lock.acquire('/work/proj', { timeoutMs: 100 });
  releaseAgain();
});

test('工作区锁：陈旧锁（死 pid）会被接管', async () => {
  const dir = mkdtempSync(join(root, 'stale-'));
  writeFileSync(
    join(dir, `${(await import('node:crypto')).createHash('sha256').update('/work/proj').digest('hex').slice(0, 16)}.lock`),
    JSON.stringify({ token: 'old', pid: 999999, ts: Date.now() - 10 * 60_000, key: '/work/proj' }),
    'utf8',
  );
  const lock = new WorkspaceLock({ dir });
  const release = await lock.acquire('/work/proj', { timeoutMs: 500, pollMs: 10 });
  release();
});
