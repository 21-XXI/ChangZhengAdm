import { createAskUserTool } from './ask.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'ask',
  setup(ctx: PluginContext) {
    ctx.provide('ask.create', createAskUserTool);
  },
};
