import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasWriteConflict, planWaves } from '../src/plugins/workflow/orchestrator/schedule.ts';
import type { TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';

function graphOf(nodes: Array<{ id: string; dependsOn?: string[]; profile?: string }>): TaskGraph {
  return {
    id: 'g',
    brief: 'b',
    nodes: nodes.map((node) => ({
      id: node.id,
      title: node.id,
      profile: node.profile ?? 'implement',
      instruction: 'x',
      dependsOn: node.dependsOn ?? [],
    })),
  };
}

test('波次：线性依赖 → 每层一个节点', () => {
  const waves = planWaves(graphOf([{ id: 'a' }, { id: 'b', dependsOn: ['a'] }, { id: 'c', dependsOn: ['b'] }]));
  assert.deepEqual(
    waves.map((wave) => wave.nodeIds),
    [['a'], ['b'], ['c']],
  );
});

test('波次：菱形依赖 → 中间两个可并发', () => {
  const waves = planWaves(
    graphOf([
      { id: 'a' },
      { id: 'b', dependsOn: ['a'] },
      { id: 'c', dependsOn: ['a'] },
      { id: 'd', dependsOn: ['b', 'c'] },
    ]),
  );
  assert.deepEqual(
    waves.map((wave) => wave.nodeIds),
    [['a'], ['b', 'c'], ['d']],
  );
});

test('波次：无依赖的多个节点同在第 0 波', () => {
  const waves = planWaves(graphOf([{ id: 'a' }, { id: 'b' }, { id: 'c' }]));
  assert.equal(waves.length, 1);
  assert.deepEqual(waves[0].nodeIds, ['a', 'b', 'c']);
});

test('波次：环与悬空依赖都直接报错', () => {
  assert.throws(() => planWaves(graphOf([{ id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] }])), /存在环/);
  assert.throws(() => planWaves(graphOf([{ id: 'a', dependsOn: ['ghost'] }])), /不存在的节点/);
});

test('写冲突粗判：同波次写同一批 glob 视为冲突', () => {
  const sameScope = graphOf([
    { id: 'a', profile: 'impl' },
    { id: 'b', profile: 'impl' },
  ]);
  assert.equal(hasWriteConflict(sameScope, ['a', 'b'], () => ({ write: ['src/**'] })), true);
  assert.equal(hasWriteConflict(sameScope, ['a', 'b'], () => ({ write: [] })), false, '只读节点不会冲突');

  const distinctScope = graphOf([
    { id: 'a', profile: 'left' },
    { id: 'b', profile: 'right' },
  ]);
  const byProfile = (profile: string) => ({ write: profile === 'left' ? ['left/**'] : ['right/**'] });
  assert.equal(hasWriteConflict(distinctScope, ['a', 'b'], byProfile), false, '写不同目录不该算冲突');
});
