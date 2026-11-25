import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { IndexStore } from '../src/kernel/indexdb.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { LessonStore } from '../src/plugins/memory/lesson-store.ts';
import { MemoryStore } from '../src/plugins/memory/store.ts';
import type { Episode, EpisodeSeed, LessonSeed } from '../src/plugins/memory/types.ts';

const root = join(process.cwd(), '.harness', 'test-index');
mkdirSync(root, { recursive: true });

function tempDir(): string {
  return mkdtempSync(join(root, 'idx-'));
}

function episode(overrides: Partial<Episode> = {}): Episode {
  return {
    episodeId: 'ep_1',
    ts: '2026-01-01T00:00:00.000Z',
    sessionId: 's1',
    signature: 'sig',
    learnable: true,
    evidence: 'strong',
    task: { brief: '修改缓存失效逻辑' },
    outcome: { status: 'verified', tokens: { input: 1, output: 1 } },
    actions: { steps: 1, tools: [], filesChanged: [], retries: 0 },
    reward: { scalar: 1 },
    hash: 'sha256:x',
    ...overrides,
  } as unknown as Episode;
}

const lessonSeed: LessonSeed = {
  kind: 'env-fact',
  text: '缓存目录在 .cache',
  signature: '*',
  appliesTo: ['src/**'],
  confidence: 0.8,
  ttlDays: 30,
  sourceEpisodes: ['ep_1'],
};

test('索引：会话列表/搜索、Episode/Lesson 检索、持久化', () => {
  const dir = tempDir();
  const file = join(dir, 'index.sqlite');
  const index = new IndexStore(file);
  index.upsertSession(
    {
      version: 1,
      id: 'sess_1',
      createdAt: '2026-01-01T00:00:00.000Z',
      cwd: '/work/proj',
      model: 'mock',
      workspaceId: 'w1',
      mode: 'standard',
    },
    { title: '修缓存', events: 3, lastSeq: 3 },
  );
  assert.equal(index.sessionCount(), 1);
  assert.equal(index.listSessions()[0].title, '修缓存');
  assert.equal(index.searchSessions('缓存').length, 1);

  index.upsertEpisode(episode());
  assert.equal(index.episodeCount(), 1);
  assert.equal(index.searchEpisodes('缓存').length, 1, '中文短词应能查到');
  assert.equal(index.searchEpisodes('修改').length, 1);

  index.upsertLesson({ ...lessonSeed, lessonId: 'ls_1', support: 1, contradict: 0, ts: '2026-01-01T00:00:00.000Z' });
  assert.equal(index.lessonCount(), 1);
  assert.equal(index.searchLessons('缓存').length, 1);
  index.close();

  const reopened = new IndexStore(file);
  assert.equal(reopened.sessionCount(), 1);
  assert.equal(reopened.episodeCount(), 1);
  assert.equal(reopened.lessonCount(), 1);
  reopened.removeSession('sess_1');
  assert.equal(reopened.sessionCount(), 0);
  reopened.close();
});

test('SessionStore 索引钩子：创建/追加/删除同步到索引', () => {
  const dir = tempDir();
  const index = new IndexStore(join(dir, 'index.sqlite'));
  const store = new SessionStore(join(dir, 'sessions'), { index });
  const session = Session.create(store, { cwd: dir, model: 'mock' });
  session.append('user/message', { content: '修一下缓存  ' });
  session.flush();

  const row = index.listSessions()[0];
  assert.equal(row.id, session.id);
  assert.equal(row.title, '修一下缓存');
  assert.ok(row.events >= 1);
  assert.ok(row.lastSeq >= 1);

  store.delete(session.id);
  assert.equal(index.sessionCount(), 0);
  index.close();
});

test('MemoryStore / LessonStore 写入时更新索引', () => {
  const dir = tempDir();
  const index = new IndexStore(join(dir, 'index.sqlite'));
  const store = new MemoryStore({ root: join(dir, 'memory'), fsync: false, retentionDays: 0, index });
  store.append({ ...episode(), episodeId: 'ep_x' } as unknown as EpisodeSeed);
  assert.equal(index.searchEpisodes('缓存').length, 1);
  store.close();

  const lessons = new LessonStore({ root: join(dir, 'memory'), fsync: false, index });
  lessons.append(lessonSeed);
  assert.equal(index.searchLessons('缓存').length, 1);
  lessons.close();
  index.close();
});
