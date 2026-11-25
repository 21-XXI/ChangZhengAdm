import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../src/plugins/memory/store.ts';
import type { EpisodeSeed } from '../src/plugins/memory/types.ts';

const root = join(process.cwd(), '.harness', 'test-retention');
mkdirSync(root, { recursive: true });

function seed(ts: string): EpisodeSeed {
  return {
    episodeId: `ep_${ts}`,
    ts,
    sessionId: 's1',
    signature: 'sig',
    learnable: true,
    evidence: 'strong',
    outcome: { status: 'verified', tokens: { input: 1, output: 1 } },
    actions: { steps: 1, tools: [], filesChanged: [], retries: 0 },
    reward: { scalar: 1 },
  } as unknown as EpisodeSeed;
}

test('Episode 保留：90 天前分段归档，链锚点保持可继续追加', () => {
  const dir = mkdtempSync(join(root, 'ret-'));
  const first = new MemoryStore({ root: dir, fsync: false, retentionDays: 0, now: () => new Date('2025-01-01T00:00:00Z') });
  const archivedRecord = first.append(seed('2025-01-01T00:00:00.000Z'));
  first.close();

  // 一年后重新打开：旧分段应被移到 archive/
  const second = new MemoryStore({ root: dir, fsync: false, retentionDays: 90, now: () => new Date('2026-01-01T00:00:00Z') });
  assert.equal(second.list().length, 0, '归档后不再出现在活动列表');
  assert.ok(existsSync(join(dir, 'archive', 'episodes', '2025-01-01.jsonl')), '旧分段应移入 archive');
  assert.equal(second.lastHash, archivedRecord.hash, '链锚点应接上归档末尾');

  const fresh = second.append(seed('2026-01-01T00:00:00.000Z'));
  assert.equal(fresh.prevHash, archivedRecord.hash, '新记录应接在归档锚点之后');
  second.close();

  const third = new MemoryStore({ root: dir, fsync: false, retentionDays: 90, now: () => new Date('2026-01-02T00:00:00Z') });
  assert.equal(third.corrupted, false, '归档 + 新增后哈希链仍可验证');
  assert.equal(third.list().length, 1);
  assert.equal(third.list()[0].episodeId, 'ep_2026-01-01T00:00:00.000Z');
  assert.ok(readdirSync(join(dir, 'archive', 'episodes')).includes('2025-01-01.jsonl'));
  third.close();
});

test('Episode 保留：retentionDays=0 时永不归档', () => {
  const dir = mkdtempSync(join(root, 'keep-'));
  const store = new MemoryStore({ root: dir, fsync: false, retentionDays: 0, now: () => new Date('2026-01-01T00:00:00Z') });
  store.append(seed('2020-01-01T00:00:00.000Z'));
  store.close();
  const reopened = new MemoryStore({ root: dir, fsync: false, retentionDays: 0, now: () => new Date('2026-01-01T00:00:00Z') });
  assert.equal(reopened.list().length, 1);
  assert.equal(existsSync(join(dir, 'archive')), false);
  reopened.close();
});
