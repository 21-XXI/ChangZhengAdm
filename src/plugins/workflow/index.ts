/**
 * 基础插件：workflow。
 *
 * 模式辅助、PTC 运行时、编排器；具体模式由 mode-* 用户插件注册。
 */

import modes from './modes/index.ts';
import orchestrator from './orchestrator/index.ts';
import ptc from './ptc/index.ts';
import type { HarnessPlugin, PluginContext } from '../../kernel/plugin/types.ts';

const parts: HarnessPlugin[] = [modes, ptc, orchestrator];

export default {
  id: 'workflow',
  setup(ctx: PluginContext) {
    for (const part of parts) part.setup?.(ctx);
  },
} satisfies HarnessPlugin;
