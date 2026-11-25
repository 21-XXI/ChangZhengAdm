/**
 * bench → trials：把“同一任务在两种策略下的运行记录”折算成 Gate 评测样本。
 *
 * 门控本身不做任务执行；它只消费 trials。这里负责把 run 记录映射成
 * { current, candidate } 的 reward / hardFloor / cost，让 bench 或回放结果能直接喂给门控。
 */

import type { Run } from '../workflow/orchestrator/types.ts';
import type { GateTrial } from './policies.ts';

export interface RunPair {
  current: Run;
  candidate: Run;
}

function statusReward(status: string): number {
  if (status === 'passed') return 1;
  if (status === 'unverified') return 0.7;
  return 0;
}

function statusHardFloor(status: string): boolean {
  return status === 'passed' || status === 'unverified';
}

function measure(run: Run, nodeId: string): { reward: number; hardFloor: boolean; cost: number } | null {
  const node = run.nodes.find((item) => item.nodeId === nodeId);
  if (!node) return null;
  return {
    reward: statusReward(node.status),
    hardFloor: statusHardFloor(node.status),
    cost: node.ledger.steps,
  };
}

/** 按节点 id 对齐 pair；缺节点的 pair 跳过（不编造对照） */
export function trialsFromRunPairs(pairs: RunPair[]): GateTrial[] {
  const trials: GateTrial[] = [];
  for (const pair of pairs) {
    for (const node of pair.current.nodes) {
      const current = measure(pair.current, node.nodeId);
      const candidate = measure(pair.candidate, node.nodeId);
      if (!current || !candidate) continue;
      trials.push({ current, candidate });
    }
  }
  return trials;
}
