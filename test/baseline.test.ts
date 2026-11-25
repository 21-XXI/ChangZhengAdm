import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildBaselineGraph, compareRuns, splitByKind } from '../src/plugins/workflow/orchestrator/baseline.ts';
import type { Run, TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';

const graph = {
  id: 'g1',
  brief: '给 scope 补 dist 拒绝规则',
  nodes: [
    {
      id: 'n1',
      title: '实现',
      profile: 'implement',
      instruction: '改 scope.ts',
      dependsOn: [],
      acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
    },
    {
      id: 'n2',
      title: '验收',
      profile: 'verify',
      instruction: '跑测试',
      dependsOn: ['n1'],
      acceptance: [{ kind: 'cmd', cmd: 'node --test test/scope.test.ts' }],
    },
  ],
} as unknown as TaskGraph;

function runOf(id: string, kind: Run['kind'], input: number, output: number, retries = 0): Run {
  return {
    id,
    graphId: 'g1',
    brief: graph.brief,
    status: 'completed',
    kind,
    nodes: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    ledger: { inputTokens: input, outputTokens: output, steps: 3, retries },
  };
}

test('基线图：单节点、指令就是 brief、验收项取并集', () => {
  const baseline = buildBaselineGraph(graph, 'implement');

  assert.equal(baseline.nodes.length, 1);
  assert.equal(baseline.nodes[0].instruction, graph.brief);
  assert.equal(baseline.nodes[0].profile, 'implement');
  assert.deepEqual(baseline.nodes[0].dependsOn, []);
  assert.equal(baseline.nodes[0].acceptance?.length, 2, '两条验收都要继承');
  assert.equal(baseline.id, 'g1__baseline');
  assert.equal(baseline.brief, graph.brief);
});

test('基线图：没有验收项时不伪造', () => {
  const noAcceptance: TaskGraph = { ...graph, nodes: [{ ...graph.nodes[0], acceptance: undefined }] };
  const baseline = buildBaselineGraph(noAcceptance, 'implement');
  assert.equal(baseline.nodes[0].acceptance, undefined);
});

test('对照：省了 / 持平 / 多花 三种结论', () => {
  const orchestrated = runOf('run_a', 'orchestrated', 1000, 100);
  const baseline = runOf('base_a', 'baseline', 2000, 200);
  const saved = compareRuns(orchestrated, baseline);
  assert.equal(saved.valid, true);
  assert.equal(saved.savedInputTokens, 1000);
  assert.equal(saved.savedPercent, 50);
  assert.equal(saved.verdict, '编排省了 50% 的输入 token');

  const tie = compareRuns(orchestrated, runOf('base_b', 'baseline', 1000, 100));
  assert.equal(tie.savedInputTokens, 0);
  assert.equal(tie.verdict, '两者输入 token 持平');

  const worse = compareRuns(orchestrated, runOf('base_c', 'baseline', 500, 50));
  assert.equal(worse.savedInputTokens, -500);
  assert.equal(worse.verdict, '编排反而多花了 100% 的输入 token');
});

test('对照：跑失败或没花 token 一律判为无效，不能算省 100%', () => {
  const ok = runOf('run_a', 'orchestrated', 1000, 100);
  const zero = runOf('base_zero', 'baseline', 0, 0);
  const invalidZero = compareRuns(ok, zero);
  assert.equal(invalidZero.valid, false);
  assert.equal(invalidZero.savedPercent, 0);
  assert.match(invalidZero.verdict, /基线没有产生 usage/);

  const failed = { ...runOf('run_failed', 'orchestrated', 1000, 100), status: 'failed' as const };
  const invalidStatus = compareRuns(failed, runOf('base_ok', 'baseline', 2000, 200));
  assert.equal(invalidStatus.valid, false);
  assert.match(invalidStatus.verdict, /编排未完成/);
});

test('按 kind 拆分成本', () => {
  const runs = [
    runOf('run_1', 'orchestrated', 1000, 100),
    runOf('run_2', undefined, 500, 50),
    runOf('base_1', 'baseline', 3000, 300),
  ];
  const split = splitByKind(runs);
  assert.equal(split.orchestrated?.runs, 2, '未标 kind 的按编排计');
  assert.equal(split.orchestrated?.inputTokens, 1500);
  assert.equal(split.baseline?.runs, 1);
  assert.equal(split.baseline?.inputTokens, 3000);
});
