/**
 * 原生插件：沙箱管理器。
 *
 * 当前只提供 SandboxManager 实例；P2 后续把 wsl/bwrap/seatbelt/passthrough 后端也注册成插件。
 */

import { SandboxManager } from './manager.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export default {
  id: 'sandbox',
  setup(ctx: PluginContext) {
    ctx.provide('sandbox.create', () => new SandboxManager());
  },
};
