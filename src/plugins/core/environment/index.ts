import { probeProject, renderProjectEnv } from './probe.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'environment',
  setup(ctx: PluginContext) {
    ctx.provide('environment.probe', probeProject);
    ctx.provide('environment.render', renderProjectEnv);
  },
};
