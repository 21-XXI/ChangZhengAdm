import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { installToolArtifact, uninstallToolArtifact, validateToolArtifact } from '../src/plugins/memory/artifacts.ts';
import { buildCapsule } from '../src/plugins/memory/capsule.ts';
import { FeedbackStore } from '../src/plugins/memory/feedback.ts';
import { trialsFromRunPairs } from '../src/plugins/memory/trials.ts';
import type { Lesson } from '../src/plugins/memory/types.ts';
import type { Run } from '../src/plugins/workflow/orchestrator/types.ts';

const root = join(process.cwd(), '.harness', 'test-memory-loop');
mkdirSync(root, { recursive: true });

function tempDir(): string {
  return mkdtempSync(join(root, 'm-'));
}

function lesson(id: string, text: string, sourceEpisodes: string[]): Lesson {
  return {
    lessonId: id,
    kind: 'recipe',
    text,
    signature: '*',
    appliesTo: [],
    confidence: 0.8,
    support: 1,
    contradict: 0,
    ttlDays: 30,
    sourceEpisodes,
    ts: '2026-01-01T00:00:00.000Z',
  };
}

test('用户反馈：持久化、计数，并让 down 的经验降权', () => {
  const dir = tempDir();
  const feedback = new FeedbackStore({ root: dir, fsync: false });
  feedback.set('ep_bad', 'down');
  feedback.set('ep_good', 'up');
  assert.equal(feedback.signalFor('ep_bad'), 'down');
  assert.deepEqual(feedback.counts(), { up: 1, down: 1 });
  feedback.close();

  const reopened = new FeedbackStore({ root: dir, fsync: false });
  assert.equal(reopened.signalFor('ep_good'), 'up');
  reopened.close();

  const lessons = [lesson('ls_bad', '修缓存先看失效逻辑', ['ep_bad']), lesson('ls_good', '修缓存先看失效逻辑', ['ep_good'])];
  const capsule = buildCapsule(lessons, {
    query: '修缓存',
    minScore: 0,
    now: new Date('2026-01-10T00:00:00Z'),
    signalFor: (episodeId) => (episodeId === 'ep_bad' ? 'down' : episodeId === 'ep_good' ? 'up' : null),
  });
  const bad = capsule.entries.find((entry) => entry.lesson.lessonId === 'ls_bad')!;
  const good = capsule.entries.find((entry) => entry.lesson.lessonId === 'ls_good')!;
  assert.ok(good.score > bad.score, `up 应高于 down：${good.score} vs ${bad.score}`);
});

test('插件版本：升级备份旧目录、清单写版本，卸载清理目录与条目', () => {
  const dir = tempDir();
  const make = (version: string) =>
    validateToolArtifact({
      pluginId: 'ver-tool',
      version,
      title: '版本工具',
      files: { 'index.ts': `export default { id: 'ver-tool', setup() {} };\n// ${version}\n` },
      cases: [{ name: 'ok', args: {} }],
    });
  installToolArtifact(dir, make('1.0.0'));
  const installed = installToolArtifact(dir, make('2.0.0'));
  assert.equal(installed.version, '2.0.0');
  const backups = readdirSync(join(dir, '.harness', 'plugins', '.backup'));
  assert.ok(backups.some((name) => name.startsWith('ver-tool-')), '升级应备份旧版本');
  assert.match(readFileSync(join(dir, '.harness', 'plugins', 'ver-tool', 'index.ts'), 'utf8'), /2\.0\.0/);
  const config = JSON.parse(readFileSync(join(dir, '.harness', 'plugins.json'), 'utf8')) as { plugins: Array<{ id: string; version?: string }> };
  assert.equal(config.plugins.find((plugin) => plugin.id === 'ver-tool')?.version, '2.0.0');

  const removed = uninstallToolArtifact(dir, 'ver-tool');
  assert.equal(removed.removedDir, true);
  assert.equal(removed.removedEntry, true);
  assert.equal(existsSync(join(dir, '.harness', 'plugins', 'ver-tool')), false);
});

test('bench → trials：按节点对齐两种运行，失败/成本进入 trial', () => {
  const base = {
    id: 'run_c',
    graphId: 'g',
    brief: 'b',
    status: 'completed',
    kind: 'orchestrated',
    startedAt: '2026-01-01T00:00:00.000Z',
    ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
  } as const;
  const run = (id: string, status: 'passed' | 'failed', steps: number): Run => ({
    ...base,
    id,
    nodes: [
      { nodeId: 'n1', title: '一', profile: 'p', status, acceptance: [], ledger: { inputTokens: 1, outputTokens: 1, retries: 0, steps } },
    ],
  } as Run);
  const trials = trialsFromRunPairs([{ current: run('run_c', 'failed', 5), candidate: run('run_d', 'passed', 3) }]);
  assert.equal(trials.length, 1);
  assert.equal(trials[0].current.reward, 0);
  assert.equal(trials[0].candidate.reward, 1);
  assert.equal(trials[0].candidate.cost, 3);
});
