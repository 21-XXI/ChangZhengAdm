/**
 * 基础插件：core。
 *
 * 入口只做装配；具体能力在各自的子目录里，仍可单独 import/测试。
 */

import agents from './agents/index.ts';
import ask from './ask/index.ts';
import environment from './environment/index.ts';
import llm from './llm/index.ts';
import sandbox from './sandbox/index.ts';
import shell from './shell/index.ts';
import tools from './tools/index.ts';
import type { HarnessPlugin, PluginContext } from '../../kernel/plugin/types.ts';

const parts: HarnessPlugin[] = [agents, llm, tools, shell, sandbox, environment, ask];

export default {
  id: 'core',
  setup(ctx: PluginContext) {
    for (const part of parts) part.setup?.(ctx);
  },
} satisfies HarnessPlugin;
