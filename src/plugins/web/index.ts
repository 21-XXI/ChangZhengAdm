import { WebServer } from './server.ts';
import type { WebServerOptions } from './server.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';

export default {
  id: 'web',
  setup(ctx: PluginContext) {
    ctx.provide('web.createServer', (options: WebServerOptions) => new WebServer(options));
  },
};
