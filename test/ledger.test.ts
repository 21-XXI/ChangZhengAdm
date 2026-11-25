import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { executeGraph } from '../src/plugins/workflow/orchestrator/execute.ts';
import { RunStore } from '../src/plugins/workflow/orchestrator/store.ts';
import type { Run } from '../src/plugins/workflow/orchestrator/types.ts';

const root = join(process.cwd(), '.harness', 'test-ledger');
mkdirSync(root, { recursive: true });

function makeRun(id: string, profile: string, input: number, output: number): Run {
  return {
    id,
    graphId: 'g1',
    brief: '演示',
    status: 'completed',
    nodes: [
      {
        nodeId: 'n1',
        title: '一',
        profile,
        status: 'passed',
        acceptance: [],
        ledger: { inputTokens: input, outputTokens: output, retries: 1, steps: 2 },
      },
    ],
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ledger: { inputTokens: input, outputTokens: output, retries: 1, steps: 2 },
  };
}

test('账本落盘：save / list / get 往返，且不留临时文件', () => {
  const dir = mkdtempSync(join(root, 'store-'));
  const store = new RunStore(dir);

  store.save(makeRun('run_a', 'implement', 100, 10));
  store.save(makeRun('run_b', 'verify', 50, 5));

  assert.equal(store.list().length, 2);
  assert.equal(store.get('run_a')?.ledger.inputTokens, 100);
  assert.equal(store.get('nope'), null);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
    '临时文件应被 rename 吃掉',
  );
  assert.ok(existsSync(join(dir, 'run_a.json')));
});

test('账本聚合：总量 + 按 profile 拆分', () => {
  const dir = mkdtempSync(join(root, 'agg-'));
  const store = new RunStore(dir);
  store.save(makeRun('run_1', 'implement', 1000, 100));
  store.save(makeRun('run_2', 'implement', 500, 50));
  store.save(makeRun('run_3', 'verify', 200, 20));

  const summary = store.aggregate();
  assert.equal(summary.runs, 3);
  assert.equal(summary.inputTokens, 1700);
  assert.equal(summary.outputTokens, 170);
  assert.equal(summary.retries, 3);
  assert.equal(summary.byProfile.implement.nodes, 2);
  assert.equal(summary.byProfile.implement.inputTokens, 1500);
  assert.equal(summary.byProfile.verify.inputTokens, 200);
});

test('执行器在每个节点后回调 onRunUpdate（供落盘）', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'run-')));
  const snapshots: Run[] = [];

  const graph = {
    id: 'g1',
    brief: 'b',
    nodes: [
      { id: 'n1', title: '一', profile: 'p', instruction: 'x', dependsOn: [] },
      { id: 'n2', title: '二', profile: 'p', instruction: 'y', dependsOn: ['n1'] },
    ],
  };

  await executeGraph(graph as any, {
    workspace: process.cwd(),
    store,
    profiles: [
      {
        id: 'p',
        name: 'p',
        role: 'r',
        model: { provider: 'mock', model: 'mock' },
        tools: { include: ['read'] },
        scope: { read: ['**'], write: [] },
      },
    ],
    createAdapter: () =>
      new MockAdapter(() => [
        { kind: 'text', delta: 'ok' },
        { kind: 'usage', input: 10, output: 1 },
        { kind: 'finish', reason: 'stop' },
      ]),
    makeTools: () => [],
    onRunUpdate: (run: unknown) => snapshots.push(JSON.parse(JSON.stringify(run))),
  } as any);

  // 起步一次 + 每节点一次 + 收尾一次
  assert.ok(snapshots.length >= 4, `应至少 4 次回调，实际 ${snapshots.length}`);
  assert.equal(snapshots[snapshots.length - 1].ledger.inputTokens, 20);
  assert.equal(snapshots[snapshots.length - 1].status, 'completed');
});

