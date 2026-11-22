import { AgentStore, agentsPath } from './store.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export interface AgentServices {
  open: (cwd: string, model: string) => AgentStore;
  path: (cwd: string) => string;
}

export default {
  id: 'agents',
  setup(ctx: PluginContext) {
    ctx.provide<AgentServices>('agents', {
      open: (cwd, model) => new AgentStore(cwd, model),
      path: agentsPath,
    });
  },
};
