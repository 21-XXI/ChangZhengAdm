import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import type { HarnessProfile, ToolId } from '../presets/profile.ts';
import { TOOL_IDS } from '../presets/profile.ts';
import { defaultAgent, defaultAgents } from './defaults.ts';
import type { AgentMode, AgentsFile, ModeAgentConfig } from './types.ts';

export function agentsPath(cwd: string): string {
  return join(cwd, '.harness', 'agents.json');
}

function normalizeTools(raw: unknown): ToolId[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HarnessError('AGENT_INVALID', 'agent.tools.include 至少要有一个工具');
  }
  const normalized = raw.map((tool) => (tool === 'pwsh' || tool === 'bash' ? 'shell' : tool));
  const unique = [...new Set(normalized)];
  for (const tool of unique) {
    if (!TOOL_IDS.includes(tool as ToolId)) {
      throw new HarnessError('AGENT_INVALID', `agent 引用了未知工具：${String(tool)}；可用：${TOOL_IDS.join(', ')}`);
    }
  }
  return unique as ToolId[];
}

function mergeAgent(base: ModeAgentConfig, raw: Partial<ModeAgentConfig>): ModeAgentConfig {
  const model = { ...base.model, ...(raw.model ?? {}) };
  if (typeof model.provider !== 'string' || !model.provider || typeof model.model !== 'string' || !model.model) {
    throw new HarnessError('AGENT_INVALID', 'agent.model 需要 { provider, model }');
  }
  // 旧配置/旧默认值里常见的无效模型名，DeepSeek 端点只接受 deepseek-flash / deepseek-v4-pro
  if (model.model === 'deepseek') model.model = 'deepseek-flash';
  if (model.model === 'gpt-4o-mini' && String(model.baseUrl ?? '').includes('deepseek')) model.model = 'deepseek-flash';
  const scope = {
    read: raw.scope?.read ?? base.scope.read,
    write: raw.scope?.write ?? base.scope.write,
    deny: raw.scope?.deny ?? base.scope.deny,
  };
  if (!Array.isArray(scope.read) || !Array.isArray(scope.write)) {
    throw new HarnessError('AGENT_INVALID', 'agent.scope 需要 { read: string[], write: string[] }');
  }
  const context = { window: raw.context?.window ?? base.context.window };
  if (!Number.isFinite(context.window) || context.window <= 0) {
    throw new HarnessError('AGENT_INVALID', 'agent.context.window 必须是正数');
  }
  const compaction = { ...base.compaction, ...(raw.compaction ?? {}) };
  const tools = raw.tools ? { include: normalizeTools(raw.tools.include) } : base.tools;
  return {
    ...base,
    ...raw,
    model,
    tools,
    scope,
    sandbox: raw.sandbox ?? base.sandbox,
    context,
    compaction,
  };
}

export class AgentStore {
  readonly cwd: string;
  readonly model: string;
  readonly file: string;
  private agents: Record<string, ModeAgentConfig>;

  constructor(cwd: string, model: string) {
    this.cwd = cwd;
    this.model = model;
    this.file = agentsPath(cwd);
    this.agents = defaultAgents(model);
    if (existsSync(this.file)) {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as AgentsFile;
      if (!parsed || typeof parsed !== 'object' || !parsed.agents || typeof parsed.agents !== 'object') {
        throw new HarnessError('AGENT_INVALID', `${this.file} 需要形如 {"agents": {...}}`);
      }
      for (const [mode, config] of Object.entries(parsed.agents)) {
        this.agents[mode] = mergeAgent(defaultAgent(mode, model), config ?? {});
      }
    }
  }

  list(): Record<string, ModeAgentConfig> {
    return this.agents;
  }

  resolve(mode: string): ModeAgentConfig {
    return this.agents[mode] ?? this.agents.standard ?? defaultAgent(mode, this.model);
  }

  profile(mode: string): HarnessProfile {
    const agent = this.resolve(mode);
    return {
      id: `agent:${mode}`,
      name: `agent:${mode}`,
      role: '',
      backend: agent.backend,
      externalApproved: agent.externalApproved,
      externalNetworkApproved: agent.externalNetworkApproved,
      model: agent.model,
      tools: agent.tools,
      scope: agent.scope,
      sandbox: agent.sandbox,
      compaction: {
        enabled: agent.compaction.enabled,
        contextWindow: agent.context.window,
        thresholdRatio: agent.compaction.thresholdRatio,
        retainRatio: agent.compaction.retainRatio,
      },
      notes: '',
    };
  }

  save(mode: string, patch: Partial<ModeAgentConfig>): ModeAgentConfig {
    const next = mergeAgent(this.resolve(mode), patch);
    this.agents[mode] = next;
    const file: AgentsFile = {
      version: 1,
      agents: Object.fromEntries(
        Object.entries(this.agents).map(([id, config]) => [
          id,
          {
            backend: config.backend,
            externalApproved: config.externalApproved,
            externalNetworkApproved: config.externalNetworkApproved,
            model: config.model,
            tools: config.tools,
            scope: config.scope,
            sandbox: config.sandbox,
            reasoningEffort: config.reasoningEffort,
            permission: config.permission,
            context: config.context,
            compaction: config.compaction,
          },
        ]),
      ),
    };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    return next;
  }
}
