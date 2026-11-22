import { buildBaselineGraph, compareRuns, splitByKind } from './baseline.ts';
import { executeGraph } from './execute.ts';
import { createOrchestrationTools } from './orchestrate.ts';
import { planGraph, validateTaskGraph } from './plan.ts';
import { RunStore } from './store.ts';
import { loadTask, saveTask, taskFile, taskRelativePath, updateTask } from './tasks.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'orchestrator',
  setup(ctx: PluginContext) {
    ctx.provide('orchestrator', {
      executeGraph,
      planGraph,
      validateTaskGraph,
      createOrchestrationTools,
      buildBaselineGraph,
      compareRuns,
      splitByKind,
      RunStore,
      tasks: { loadTask, saveTask, taskFile, taskRelativePath, updateTask },
    });
  },
};
