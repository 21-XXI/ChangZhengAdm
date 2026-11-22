import { createPtcTool } from './ptc.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'ptc',
  setup(ctx: PluginContext) {
    ctx.provide('ptc.create', createPtcTool);
  },
};
