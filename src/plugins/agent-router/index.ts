import { AgentRouter, ExternalLlmAdapter, discoverBackends, backendsPath } from './adapter.ts';
import type { BackendConfig, BackendInfo } from './adapter.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';

export interface AgentRouterServices {
  open: (cwd: string) => AgentRouter;
  adapter: (
    cwd: string,
    backend: string,
    sandbox?: string,
    approve?: (sandbox: string) => Promise<void>,
    approveNetwork?: () => Promise<void>,
  ) => ExternalLlmAdapter;
  list: (cwd: string) => BackendInfo[];
  backends: (cwd: string) => Record<string, BackendConfig>;
  path: (cwd: string) => string;
}

export default {
  id: 'agent-router',
  setup(ctx: PluginContext) {
    ctx.provide<AgentRouterServices>('agentRouter', {
      open: (cwd) => new AgentRouter(cwd),
      adapter: (cwd, backend, sandbox, approve, approveNetwork) =>
        new ExternalLlmAdapter(new AgentRouter(cwd), backend, sandbox, 20, approve, approveNetwork),
      list: (cwd) => new AgentRouter(cwd).list(),
      backends: (cwd) => discoverBackends(cwd),
      path: backendsPath,
    });
  },
};
