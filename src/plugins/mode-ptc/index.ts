import { MODES } from '../workflow/modes/modes.ts';
import type { PluginContext, PluginMode } from '../../kernel/plugin/types.ts';

export default {
  id: 'mode-ptc',
  setup(ctx: PluginContext) {
    const mode = MODES.find((item) => item.id === 'ptc');
    if (!mode) throw new Error('modes 插件没有提供 ptc 规格');
    ctx.modes.register(mode as unknown as PluginMode);
  },
};
