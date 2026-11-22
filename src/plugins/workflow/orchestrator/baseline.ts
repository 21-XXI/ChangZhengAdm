/**
 * 反事实基线：同一个 brief，用一个 agent + 全量工具跑一遍。
 *
 * 为什么必须做：没有基线，"省了多少 token"就只是感觉。
 * 基线不追求"做得一样好"，它只回答一个问题——**同样的输入，另一种做法的成本是多少**。
 *
 * 公平性上的三条约定（写进输出里，别让人误读）：
 * 1. 基线继承编排图的**全部验收项**（脚本是编排的产物，不带走就不公平）。
 * 2. 基线只用**一个节点**，指令就是 brief 原文。
 * 3. 基线不限制步数上限之外的任何东西——它代表"什么都不配"的默认做法。
 */

import type { Acceptance } from './acceptance.ts';
import type { LedgerSummary } from './store.ts';
import type { Run, TaskGraph } from './types.ts';

export const BASELINE_NODE_ID = 'baseline';

/** 把编排图折叠成"一个 agent 全干"的图，验收项取并集 */
export function buildBaselineGraph(graph: TaskGraph, roleName = 'baseline'): TaskGraph {
  const acceptance: Acceptance[] = graph.nodes.flatMap((node) => node.acceptance ?? []);
  const seed = graph.nodes[0]?.role;
  const role = seed
    ? { ...seed, name: roleName }
    : {
        name: roleName,
        tools: ['read', 'write', 'edit', 'glob', 'grep', 'todo', 'shell'] as TaskGraph['nodes'][number]['role']['tools'],
        scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
        sandbox: 'workspace-write' as const,
      };
  return {
    id: `${graph.id}__baseline`,
    brief: graph.brief,
    nodes: [
      {
        id: BASELINE_NODE_ID,
        title: '单 agent 基线',
        profile: roleName,
        role,
        instruction: graph.brief,
        dependsOn: [],
        acceptance: acceptance.length > 0 ? acceptance : undefined,
      },
    ],
  };
}

export interface Comparison {
  orchestrated: { id: string; inputTokens: number; outputTokens: number; steps: number; retries: number };
  baseline: { id: string; inputTokens: number; outputTokens: number; steps: number; retries: number };
  /** 正数 = 编排更省 */
  savedInputTokens: number;
  savedOutputTokens: number;
  savedPercent: number;
  /** false 时这个对照不能用于统计（有一方没跑完/没花 token） */
  valid: boolean;
  /** 人话结论，直接给 UI/终端用 */
  verdict: string;
}

function pct(saved: number, base: number): number {
  if (base <= 0) return 0;
  return Math.round((saved / base) * 1000) / 10;
}

export function compareRuns(orchestrated: Run, baseline: Run): Comparison {
  const savedInput = baseline.ledger.inputTokens - orchestrated.ledger.inputTokens;
  const savedOutput = baseline.ledger.outputTokens - orchestrated.ledger.outputTokens;

  // 关键：跑失败或没花 token 的运行不能算"省了 100%"，那只是没跑
  const invalidReason =
    orchestrated.status !== 'completed'
      ? `编排未完成（${orchestrated.status}）`
      : baseline.status !== 'completed'
        ? `基线未完成（${baseline.status}）`
        : orchestrated.ledger.inputTokens === 0
          ? '编排没有产生 usage'
          : baseline.ledger.inputTokens === 0
            ? '基线没有产生 usage'
            : null;

  const valid = invalidReason === null;
  const savedPercent = valid ? pct(savedInput, baseline.ledger.inputTokens) : 0;

  const verdict = !valid
    ? `对照无效：${invalidReason}`
    : savedInput > 0
      ? `编排省了 ${savedPercent}% 的输入 token`
      : savedInput === 0
        ? '两者输入 token 持平'
        : `编排反而多花了 ${Math.abs(savedPercent)}% 的输入 token`;

  return {
    orchestrated: {
      id: orchestrated.id,
      inputTokens: orchestrated.ledger.inputTokens,
      outputTokens: orchestrated.ledger.outputTokens,
      steps: orchestrated.ledger.steps,
      retries: orchestrated.ledger.retries,
    },
    baseline: {
      id: baseline.id,
      inputTokens: baseline.ledger.inputTokens,
      outputTokens: baseline.ledger.outputTokens,
      steps: baseline.ledger.steps,
      retries: baseline.ledger.retries,
    },
    savedInputTokens: valid ? savedInput : 0,
    savedOutputTokens: valid ? savedOutput : 0,
    savedPercent,
    valid,
    verdict,
  };
}

/** 汇总里按 kind 拆分成本：编排 vs 基线 */
export function splitByKind(runs: Run[]): { orchestrated: LedgerSummary | null; baseline: LedgerSummary | null } {
  const total = (list: Run[]) => {
    const summary: LedgerSummary = { runs: 0, inputTokens: 0, outputTokens: 0, steps: 0, retries: 0, byProfile: {} };
    for (const run of list) {
      summary.runs++;
      summary.inputTokens += run.ledger.inputTokens;
      summary.outputTokens += run.ledger.outputTokens;
      summary.steps += run.ledger.steps;
      summary.retries += run.ledger.retries;
    }
    return summary;
  };
  const orchestrated = runs.filter((run) => run.kind !== 'baseline');
  const baseline = runs.filter((run) => run.kind === 'baseline');
  return {
    orchestrated: orchestrated.length ? total(orchestrated) : null,
    baseline: baseline.length ? total(baseline) : null,
  };
}
