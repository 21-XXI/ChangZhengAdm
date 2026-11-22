/**
 * 并行调度的**决策层**：把任务图切成"可以同时跑"的波次。
 *
 * 这一层是纯函数，不碰进程、不碰文件，所以能在任何环境里被测试。
 * 真正落地并行还缺两件事，都记在文件末尾。
 */

import type { TaskGraph } from './types.ts';

export interface Wave {
  index: number;
  nodeIds: string[];
}

/**
 * 按依赖分层：第 0 波是没有依赖的节点，之后每一波的节点只依赖前面波次的节点。
 * 同波次内的节点可以并发（前提是它们写不到同一批文件）。
 */
export function planWaves(graph: TaskGraph): Wave[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  for (const node of graph.nodes) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) {
        throw new Error(`节点 ${node.id} 依赖了不存在的节点 ${dependency}`);
      }
    }
  }

  const depth = new Map<string, number>();
  const resolve = (id: string, stack: Set<string>): number => {
    const cached = depth.get(id);
    if (cached !== undefined) return cached;
    if (stack.has(id)) throw new Error('任务图存在环，无法调度');
    stack.add(id);
    const node = byId.get(id)!;
    const value =
      node.dependsOn.length === 0 ? 0 : Math.max(...node.dependsOn.map((dependency) => resolve(dependency, stack))) + 1;
    stack.delete(id);
    depth.set(id, value);
    return value;
  };

  for (const node of graph.nodes) resolve(node.id, new Set());

  const waves: Wave[] = [];
  for (const node of graph.nodes) {
    const level = depth.get(node.id)!;
    if (!waves[level]) waves[level] = { index: level, nodeIds: [] };
    waves[level].nodeIds.push(node.id);
  }
  return waves.filter(Boolean);
}

/** 同一波次里是否有两个节点会写同一批文件（粗判：写 scope 的 glob 是否完全相同） */
export function hasWriteConflict(
  graph: TaskGraph,
  nodeIds: string[],
  scopeOf?: (profileId: string) => { write: string[] },
): boolean {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  for (const id of nodeIds) {
    const node = byId.get(id);
    if (!node) continue;
    const write = node.role?.scope.write ?? scopeOf?.(node.profile ?? node.id).write ?? [];
    // 空写权限不构成冲突
    if (write.length === 0) continue;
    const key = [...write].sort().join('|');
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * 还没实现的两件事（为什么现在不做）：
 *
 * 1. **隔离策略**：并行节点必须有独立工作区，否则两个 agent 同时改同一棵树必然互相踩。
 *    可选方案：git worktree（需要仓库）或整目录拷贝（不需要 git，但合并要人工）。
 *    当前工作区不是 git 仓库，且沙箱禁止 spawn，两条路都无法在这里验证。
 *
 * 2. **合并与验收**：并行产出的分支要能合并回主树，并且合并后重跑验收。
 *    这部分依赖 1 的落地形态，先做会返工。
 */
