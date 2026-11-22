/**
 * 多任务采样：同一个 brief，编排 vs 单 agent 基线，跑一批任务看中位数。
 *
 * 为什么必须采样：单点数字会被任务类型绑架。调查型任务偏爱"窄 scope + 结构化"，
 * 而一句话就能改完的任务可能反过来——编排的固定开销（每个节点一份 system prompt + 工具 schema）不划算。
 *
 * 所以这里只输出分布（中位数 / 均值 / 极值 / 标准差 / 胜负），不输出"平均省了 X%"这种骗人的单一结论。
 */

import { buildBaselineGraph, compareRuns } from '../plugins/workflow/orchestrator/baseline.ts';
import type { Comparison } from '../plugins/workflow/orchestrator/baseline.ts';
import type { Run, TaskGraph } from '../plugins/workflow/orchestrator/types.ts';

export interface BenchTask {
  id: string;
  brief: string;
}

export interface TaskResult {
  task: BenchTask;
  orchestrated: Run;
  baseline: Run;
  comparison: Comparison;
}

export interface BenchSummary {
  tasks: number;
  valid: number;
  invalid: number;
  medianPercent: number;
  meanPercent: number;
  minPercent: number;
  maxPercent: number;
  stdev: number;
  wins: number;
  ties: number;
  losses: number;
  totalInputSaved: number;
  totalOrchestratedInput: number;
  totalBaselineInput: number;
}

export interface BenchReport {
  startedAt: string;
  endedAt: string;
  /** 本轮采样的前提（验收是否可用、步数上限、profile 集合），必须跟数字一起看 */
  notes: string[];
  results: TaskResult[];
  summary: BenchSummary;
}

export interface BenchDeps {
  plan: (brief: string) => Promise<TaskGraph>;
  /** options.maxStepsPerNode 由采样器按「总预算 / 节点数」算好，两个臂共用同一总预算 */
  execute: (graph: TaskGraph, kind: 'orchestrated' | 'baseline', options: { maxStepsPerNode: number }) => Promise<Run>;
  baselineProfileId: string;
  /** 一轮任务的总步数预算；编排按节点均分，基线独享全量。默认 240 */
  totalStepBudget?: number;
  /** 计划出来的图先过一遍变换（例如裁掉无法执行的验收、把 profile 收敛到可用集合） */
  transformGraph?: (graph: TaskGraph) => TaskGraph;
  /** 写进报告的前提说明 */
  notes?: string[];
  onProgress?: (message: string) => void;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

export function summarize(results: TaskResult[]): BenchSummary {
  // 只统计有效对照：跑失败或没花 token 的样本必须剔除，否则会得出"省了 100%"的假结论
  const validResults = results.filter((result) => result.comparison.valid);
  const percents = validResults.map((result) => result.comparison.savedPercent);
  const saved = validResults.map((result) => result.comparison.savedInputTokens);

  return {
    tasks: results.length,
    valid: validResults.length,
    invalid: results.length - validResults.length,
    medianPercent: Math.round(median(percents) * 10) / 10,
    meanPercent: Math.round((percents.reduce((sum, value) => sum + value, 0) / Math.max(1, percents.length)) * 10) / 10,
    minPercent: percents.length ? Math.min(...percents) : 0,
    maxPercent: percents.length ? Math.max(...percents) : 0,
    stdev: Math.round(stdev(percents) * 10) / 10,
    wins: percents.filter((value) => value > 0).length,
    ties: percents.filter((value) => value === 0).length,
    losses: percents.filter((value) => value < 0).length,
    totalInputSaved: saved.reduce((sum, value) => sum + value, 0),
    totalOrchestratedInput: validResults.reduce((sum, result) => sum + result.orchestrated.ledger.inputTokens, 0),
    totalBaselineInput: validResults.reduce((sum, result) => sum + result.baseline.ledger.inputTokens, 0),
  };
}

export async function runBench(tasks: BenchTask[], deps: BenchDeps): Promise<BenchReport> {
  const startedAt = new Date().toISOString();
  const results: TaskResult[] = [];

  for (const [index, task] of tasks.entries()) {
    deps.onProgress?.(`[${index + 1}/${tasks.length}] 计划：${task.id}`);
    const planned = await deps.plan(task.brief);
    const graph = deps.transformGraph ? deps.transformGraph(planned) : planned;

    // 关键：两个臂用同一个总步数预算。否则"编排多花"可能只是因为它有 N 份预算。
    const budget = deps.totalStepBudget ?? 240;
    const perNode = Math.max(1, Math.ceil(budget / Math.max(1, graph.nodes.length)));

    deps.onProgress?.(
      `[${index + 1}/${tasks.length}] 编排执行：${task.id}（${graph.nodes.length} 节点 × ≤${perNode} 步）`,
    );
    const orchestrated = await deps.execute(graph, 'orchestrated', { maxStepsPerNode: perNode });

    deps.onProgress?.(`[${index + 1}/${tasks.length}] 基线执行：${task.id}（1 节点 × ≤${budget} 步）`);
    const baseline = await deps.execute(buildBaselineGraph(graph, deps.baselineProfileId), 'baseline', {
      maxStepsPerNode: budget,
    });

    const comparison = compareRuns(orchestrated, baseline);
    results.push({ task, orchestrated, baseline, comparison });
    deps.onProgress?.(
      `[${index + 1}/${tasks.length}] ${task.id}：编排 ${comparison.orchestrated.inputTokens} vs 基线 ${comparison.baseline.inputTokens}` +
        (comparison.valid
          ? ` → ${comparison.savedPercent > 0 ? '省' : comparison.savedPercent === 0 ? '平' : '多花'} ${Math.abs(comparison.savedPercent)}%`
          : ` → 无效（${comparison.verdict}）`),
    );
  }

  return {
    startedAt,
    endedAt: new Date().toISOString(),
    notes: [
      ...(deps.notes ?? []),
      `总步数预算 ${deps.totalStepBudget ?? 240} 步：编排按节点均分，基线独享全量（两个臂同预算）`,
    ],
    results,
    summary: summarize(results),
  };
}

/** 默认样本：都是只读调查型任务，不会改仓库，适合反复对比 */
export const DEFAULT_TASKS: BenchTask[] = [
  { id: 'locate', brief: '找出 src 下所有定义并导出了 function 的模块，按文件列出函数名。' },
  { id: 'explain', brief: '解释 src/kernel/session.ts 里 surfaceEntries 与 deriveMessages 的分工，以及为什么缓存要一起失效。' },
  { id: 'measure', brief: '统计 test 目录下每个测试文件的断言数量（assert.xxx 调用次数），按数量从多到少排序。' },
];

export function renderReport(report: BenchReport): string {
  const lines: string[] = [];
  for (const note of report.notes) lines.push(`※ ${note}`);
  if (report.notes.length > 0) lines.push('');
  lines.push('任务'.padEnd(12) + '编排 in'.padStart(10) + '基线 in'.padStart(10) + '结果'.padStart(12));
  for (const result of report.results) {
    const outcome = result.comparison.valid
      ? `${result.comparison.savedPercent > 0 ? '省' : result.comparison.savedPercent === 0 ? '平' : '多花'} ${Math.abs(result.comparison.savedPercent)}%`
      : '无效';
    lines.push(
      result.task.id.padEnd(12) +
        String(result.orchestrated.ledger.inputTokens).padStart(10) +
        String(result.baseline.ledger.inputTokens).padStart(10) +
        outcome.padStart(12),
    );
  }
  const s = report.summary;
  lines.push('');
  lines.push(`样本 ${s.tasks}（有效 ${s.valid} / 无效 ${s.invalid}）· 省 token ${s.wins} 次 / 持平 ${s.ties} / 多花 ${s.losses}`);
  lines.push(`节省率：中位数 ${s.medianPercent}% · 均值 ${s.meanPercent}% · 极值 ${s.minPercent}% ~ ${s.maxPercent}% · 标准差 ${s.stdev}`);
  lines.push(`总输入：编排 ${s.totalOrchestratedInput} vs 基线 ${s.totalBaselineInput}（差 ${s.totalInputSaved}）`);
  return lines.join('\n');
}

