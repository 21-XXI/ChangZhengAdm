import type { ModeAgentConfig } from './types.ts';
import type { ToolId } from '../presets/profile.ts';

export function provider(): string {
  return process.env.HARNESS_PROVIDER ?? 'deepseek';
}

const ALL_TOOLS: ToolId[] = ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'todo', 'shell', 'exports', 'web_fetch', 'web_search'];
const READ_TOOLS: ToolId[] = ['read', 'glob', 'grep', 'todo', 'shell', 'exports', 'web_fetch', 'web_search'];

function base(model: string): ModeAgentConfig {
  return {
    backend: 'llm',
    model: {
      provider: provider(),
      model,
      baseUrl: process.env.HARNESS_BASE_URL,
      apiKeyEnv: 'HARNESS_API_KEY',
    },
    tools: { include: ALL_TOOLS },
    scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
    sandbox: 'workspace-write',
    permission: 'workspace-write',
    context: { window: Number(process.env.HARNESS_CONTEXT_WINDOW ?? 64_000) },
    compaction: {
      enabled: true,
      thresholdRatio: Number(process.env.HARNESS_COMPACT_RATIO ?? 0.75),
      retainRatio: 0.16,
    },
  };
}

export function defaultAgents(model: string): Record<string, ModeAgentConfig> {
  return {
    standard: base(model),
    ptc: base(model),
    'long-horizon': {
      ...base(model),
      tools: { include: ALL_TOOLS },
      // 长程默认 agent 是系统 agent：读写 + 编排工具由运行时注入；不是角色
      scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
    },
  };
}

export function defaultAgent(mode: string, model: string): ModeAgentConfig {
  const defaults = defaultAgents(model);
  return defaults[mode] ?? { ...defaults.standard };
}

export { ALL_TOOLS, READ_TOOLS };
