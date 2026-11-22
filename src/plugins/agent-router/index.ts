import { AgentRouter, ExternalLlmAdapter, loadBackends, backendsPath } from './adapter.ts';
import type { BackendConfig } from './adapter.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';

export interface AgentRouterServices {
  open: (cwd: string) => AgentRouter;
  adapter: (cwd: string, backend: string, sandbox?: string, approve?: (sandbox: string) => Promise<void>) => ExternalLlmAdapter;
  list: (cwd: string) => Array<{ id: string; command: string }>;
  backends: (cwd: string) => Record<string, BackendConfig>;
  path: (cwd: string) => string;
}

export default {
  id: 'agent-router',
  setup(ctx: PluginContext) {
    ctx.provide<AgentRouterServices>('agentRouter', {
      open: (cwd) => new AgentRouter(cwd),
      adapter: (cwd, backend, sandbox, approve) => new ExternalLlmAdapter(new AgentRouter(cwd), backend, sandbox, 20, approve),
      list: (cwd) => Object.entries(loadBackends(cwd)).map(([id, backend]) => ({ id, command: backend.command })),
      backends: loadBackends,
      path: backendsPath,
    });
  },
};
