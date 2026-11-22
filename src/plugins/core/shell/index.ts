/**
 * 原生插件：shell 方言。
 *
 * 实现已在 `shell.ts`；这里把创建函数和 world 选择挂到 service，供后续 profile/运行时取。
 */

import { createShellTool, shellWorld } from './shell.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'shell',
  setup(ctx: PluginContext) {
    ctx.provide('shell.create', createShellTool);
    ctx.provide('shell.world', shellWorld);
  },
};
