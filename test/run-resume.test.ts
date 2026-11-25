import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { executeGraph } from '../src/plugins/workflow/orchestrator/execute.ts';
import type { Run, TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';

const root = join(process.cwd(), '.harness', 'test-run-resume');
mkdirSync(root, { recursive: true });

const profile: HarnessProfile = {
  id: 'p',
  name: 'p',
  role: 'p',
  model: { provider: 'mock', model: 'mock' },
  tools: { include: ['read'] },
  scope: { read: ['**'], write: [] },
  sandbox: 'workspace-write',
  notes: '',
};

const graph = {
  id: 'g',
  brief: '续跑测试',
  nodes: [
    { id: 'n1', title: '一', profile: 'p', instruction: 'x', dependsOn: [], role: { name: 'p', tools: ['read'], scope: { read: ['**'], write: [] } } },
    { id: 'n2', title: '二', profile: 'p', instruction: 'y', dependsOn: ['n1'], role: { name: 'p', tools: ['read'], scope: { read: ['**'], write: [] } } },
  ],
} as unknown as TaskGraph;

test('run 断点续跑：已通过节点跳过，保留 id/账本/artifact', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 's-')));
  let calls = 0;
  const adapter = {
    id: 'fake',
    async *stream() {
      calls += 1;
      yield { kind: 'text' as const, delta: 'done' };
      yield { kind: 'usage' as const, input: 5, output: 2 };
      yield { kind: 'finish' as const, reason: 'stop' as const };
    },
  };
  const prior: Run = {
    id: 'run_keep',
    graphId: 'g',
    brief: '续跑测试',
    status: 'failed',
    kind: 'orchestrated',
    graph,
    startedAt: '2026-01-01T00:00:00.000Z',
    ledger: { inputTokens: 10, outputTokens: 2, retries: 1, steps: 1 },
    nodes: [
      {
        nodeId: 'n1',
        title: '一',
        profile: 'p',
        status: 'passed',
        acceptance: [{ passed: true, summary: 'ok' }],
        ledger: { inputTokens: 10, outputTokens: 2, retries: 1, steps: 1 },
        artifact: 'n1 的结论',
      },
      {
        nodeId: 'n2',
        title: '二',
        profile: 'p',
        status: 'running',
        acceptance: [],
        ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
      },
    ],
  };

  const run = await executeGraph(graph, {
    resume: prior,
    workspace: process.cwd(),
    store,
    agent: profile,
    createAdapter: () => adapter as never,
    makeTools: () => [],
  });

  assert.equal(run.id, 'run_keep', '续跑必须沿用原 run id');
  assert.equal(run.nodes[0].status, 'passed');
  assert.equal(run.nodes[0].artifact, 'n1 的结论', '已通过节点产物不能丢');
  assert.equal(run.nodes[0].ledger.inputTokens, 10, '已通过节点账本保留');
  assert.equal(run.nodes[1].status, 'unverified', 'running 节点应重跑并完成（无验收 = unverified）');
  assert.equal(calls, 1, '只应重跑未完成节点');
  assert.ok(run.ledger.inputTokens >= 15, 'run 账本应叠加新消耗');
  assert.equal(run.status, 'completed');
});
