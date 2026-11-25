import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareRuns } from '../src/plugins/workflow/orchestrator/baseline.ts';
import type { Run, TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';
import { renderReport, runBench, summarize } from '../src/bench/run.ts';
import type { BenchTask, TaskResult } from '../src/bench/run.ts';

function fakeRun(id: string, kind: Run['kind'], input: number, output = 50): Run {
  return {
    id,
    graphId: 'g',
    brief: 'b',
    status: 'completed',
    kind,
    nodes: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    ledger: { inputTokens: input, outputTokens: output, steps: 2, retries: 0 },
  };
}

function result(taskId: string, orchestratedInput: number, baselineInput: number): TaskResult {
  const orchestrated = fakeRun(`run_${taskId}`, 'orchestrated', orchestratedInput);
  const baseline = fakeRun(`base_${taskId}`, 'baseline', baselineInput);
  return {
    task: { id: taskId, brief: `brief ${taskId}` },
    orchestrated,
    baseline,
    comparison: compareRuns(orchestrated, baseline),
  };
}

test('汇总：中位数、均值、极值、标准差、胜负计数', () => {
  const summary = summarize([
    result('a', 400, 1000), // 省 60%
    result('b', 900, 1000), // 省 10%
    result('c', 1200, 1000), // 多花 20%
  ]);

  assert.equal(summary.tasks, 3);
  assert.equal(summary.medianPercent, 10);
  assert.equal(summary.meanPercent, 16.7);
  assert.equal(summary.minPercent, -20);
  assert.equal(summary.maxPercent, 60);
  assert.equal(summary.stdev, 40.4);
  assert.equal(summary.wins, 2);
  assert.equal(summary.ties, 0);
  assert.equal(summary.losses, 1);
  assert.equal(summary.totalInputSaved, 600 + 100 + -200);
  assert.equal(summary.totalOrchestratedInput, 2500);
  assert.equal(summary.totalBaselineInput, 3000);
});

test('汇总：无效样本被剔除，不参与中位数与胜负', () => {
  const good = result('a', 400, 1000); // 省 60%
  const failedRun: TaskResult = {
    task: { id: 'b', brief: 'x' },
    orchestrated: { ...fakeRun('run_b', 'orchestrated', 0, 0), status: 'failed' },
    baseline: fakeRun('base_b', 'baseline', 5000, 500),
    comparison: compareRuns({ ...fakeRun('run_b', 'orchestrated', 0, 0), status: 'failed' }, fakeRun('base_b', 'baseline', 5000, 500)),
  };

  const summary = summarize([good, failedRun]);
  assert.equal(summary.tasks, 2);
  assert.equal(summary.valid, 1);
  assert.equal(summary.invalid, 1);
  assert.equal(summary.medianPercent, 60, '无效样本不能把中位数拉成 100%');
  assert.equal(summary.wins, 1);
});

test('汇总：单样本时标准差为 0，持平计入 ties', () => {
  const one = summarize([result('a', 1000, 1000)]);
  assert.equal(one.stdev, 0);
  assert.equal(one.ties, 1);
  assert.equal(one.medianPercent, 0);
});

test('采样器：每个任务跑两次（编排 + 基线），基线图只有一个节点，两臂共享总步数预算', async () => {
  const calls: Array<{ kind: string; nodes: number; budget: number }> = [];
  const progress: string[] = [];
  const tasks: BenchTask[] = [
    { id: 't1', brief: 'brief 1' },
    { id: 't2', brief: 'brief 2' },
  ];

  const graph = {
    id: 'g',
    brief: 'b',
    nodes: [
      { id: 'n1', title: '一', profile: 'implement', instruction: 'x', dependsOn: [] },
      { id: 'n2', title: '二', profile: 'verify', instruction: 'y', dependsOn: ['n1'] },
    ],
  } as unknown as TaskGraph;

  const report = await runBench(tasks, {
    baselineProfileId: 'implement',
    totalStepBudget: 240,
    plan: async () => graph,
    execute: async (executed, kind, options) => {
      calls.push({ kind, nodes: executed.nodes.length, budget: options.maxStepsPerNode });
      return fakeRun(`${kind}_${calls.length}`, kind, kind === 'baseline' ? 3000 : 1000);
    },
    onProgress: (message) => progress.push(message),
  });

  assert.equal(calls.length, 4, '两个任务 × 两次执行');
  assert.deepEqual(
    calls.map((call) => call.kind),
    ['orchestrated', 'baseline', 'orchestrated', 'baseline'],
  );
  assert.deepEqual(
    calls.map((call) => call.nodes),
    [2, 1, 2, 1],
    '基线必须是单节点',
  );
  // 总预算 240：编排 2 节点 → 每节点 120；基线 1 节点 → 240
  assert.deepEqual(
    calls.map((call) => call.budget),
    [120, 240, 120, 240],
    '两个臂必须共享同一总预算，否则"编排更贵"只是因为它预算更多',
  );
  assert.equal(report.summary.tasks, 2);
  assert.equal(report.summary.medianPercent, 66.7);
  assert.ok(progress.length >= 6, '应有过程日志');
  assert.ok(report.notes.some((note) => note.includes('总步数预算')), '报告必须写明预算口径');
});

test('报告渲染：含表头、前提说明与每行结论', () => {
  const report = {
    startedAt: 'a',
    endedAt: 'b',
    notes: ['验收已跳过', '步数上限 60'],
    results: [result('x', 500, 1000), result('y', 900, 800)],
    summary: summarize([result('x', 500, 1000), result('y', 900, 800)]),
  };
  const text = renderReport(report);
  assert.match(text, /※ 验收已跳过/, '前提必须印在数字上面');
  assert.match(text, /编排 in/);
  assert.match(text, /基线 in/);
  assert.match(text, /x/);
  assert.match(text, /省 50%/);
  assert.match(text, /中位数/);
  assert.match(text, /样本 2/);
});
