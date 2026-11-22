import { MODES } from '../workflow/modes/modes.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';

export default {
  id: 'mode-long-horizon',
  setup(ctx: PluginContext) {
    const mode = MODES.find((item) => item.id === 'long-horizon');
    if (!mode) throw new Error('modes 插件没有提供 long-horizon 规格');
    ctx.modes.register(mode);
  },
};
