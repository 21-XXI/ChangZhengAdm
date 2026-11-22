/**
 * 原生插件：工具组装。
 *
 * 目前 buildTools 仍在 config/profile；P2 后续把工具实现和组装一起搬进来。
 */

import { buildTools } from '../presets/profile.ts';
import type { HarnessProfile } from '../presets/profile.ts';
import type { SandboxLike } from '../shell/shell.ts';
import type { SandboxPolicy } from '../sandbox/types.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export interface ToolBuildOptions {
  sandbox?: SandboxLike;
  sandboxPolicy?: SandboxPolicy;
  getTools?: () => ToolDef[];
}

export type ToolBuild = (profile: HarnessProfile, options?: ToolBuildOptions) => ToolDef[];

export default {
  id: 'tools',
  setup(ctx: PluginContext) {
    ctx.provide<ToolBuild>('tools.build', (profile, options = {}) => buildTools(profile, options));
  },
};
