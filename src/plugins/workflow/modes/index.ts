import {
  MODES,
  modeCatalog,
  modeLabel,
  modeSections,
  parseMode,
  requireMode,
} from './modes.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export interface ModeServices {
  list: () => typeof MODES;
  catalog: typeof modeCatalog;
  label: typeof modeLabel;
  sections: typeof modeSections;
  parse: typeof parseMode;
  require: typeof requireMode;
}

export default {
  id: 'modes',
  setup(ctx: PluginContext) {
    ctx.provide<ModeServices>('modes', {
      list: () => MODES,
      catalog: modeCatalog,
      label: modeLabel,
      sections: modeSections,
      parse: parseMode,
      require: requireMode,
    });
    // 具体模式由 mode-ptc / mode-long-horizon 插件注册；标准模式由 CLI 原生兜底。
  },
};
