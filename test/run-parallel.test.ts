import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { executeGraph } from '../src/plugins/workflow/orchestrator/execute.ts';
import type { TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';

const root = join(process.cwd(), '.harness', 'test-run-parallel');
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

function graph(): TaskGraph {
  return {
    id: 'g',
    brief: '并行测试',
    nodes: [
      { id: 'n1', title: '一', profile: 'p', instruction: 'x', dependsOn: [], role: { name: 'p', tools: ['read'], scope: { read: ['**'], write: [] } } },
      { id: 'n2', title: '二', profile: 'p', instruction: 'y', dependsOn: [], role: { name: 'p', tools: ['read'], scope: { read: ['**'], write: [] } } },
      { id: 'n3', title: '三', profile: 'p', instruction: 'z', dependsOn: ['n1', 'n2'], role: { name: 'p', tools: ['read'], scope: { read: ['**'], write: [] } } },
    ],
  } as unknown as TaskGraph;
}

test('图节点并行：独立分支并发，汇聚节点等全部依赖', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 's-')));
  let active = 0;
  let maxActive = 0;
  const started: string[] = [];
  const adapter = {
    id: 'slow',
    async *stream() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(`start-${started.length}`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      yield { kind: 'text' as const, delta: 'ok' };
      yield { kind: 'finish' as const, reason: 'stop' as const };
      active -= 1;
    },
  };
  const run = await executeGraph(graph(), {
    workspace: process.cwd(),
    store,
    agent: profile,
    createAdapter: () => adapter as never,
    makeTools: () => [],
    maxParallelNodes: 2,
  });
  assert.equal(run.status, 'completed');
  assert.equal(run.nodes.filter((node) => node.status === 'unverified').length, 3);
  assert.equal(maxActive, 2, `独立分支应并发两个（实际最大 ${maxActive}）`);
});

test('图节点并行：maxParallelNodes=1 时保持串行', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'serial-')));
  let active = 0;
  let maxActive = 0;
  const adapter = {
    id: 'slow',
    async *stream() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield { kind: 'text' as const, delta: 'ok' };
      yield { kind: 'finish' as const, reason: 'stop' as const };
      active -= 1;
    },
  };
  const run = await executeGraph(graph(), {
    workspace: process.cwd(),
    store,
    agent: profile,
    createAdapter: () => adapter as never,
    makeTools: () => [],
    maxParallelNodes: 1,
  });
  assert.equal(run.status, 'completed');
  assert.equal(maxActive, 1, '串行模式不能并发');
});
