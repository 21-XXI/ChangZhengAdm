/**
 * 每模式一份默认 agent 配置：不是角色，不参与编排角色注册。
 */

import type { FsScope } from '../../../kernel/scope.ts';
import type { SandboxMode } from '../sandbox/types.ts';
import type { ToolId } from '../presets/profile.ts';

export type AgentMode = string;

export interface ModeAgentConfig {
  /** 执行后端：llm（默认）/ codex / dsh / 自定义 */
  backend?: string;
  /** 允许外部 agent 写工作区（Agent 页显式勾选；Web 无审批通道时用它） */
  externalApproved?: boolean;
  /** 允许外部 agent 使用宿主网络（Web 无逐次审批通道时用） */
  externalNetworkApproved?: boolean;
  model: {
    provider: string;
    model: string;
    baseUrl?: string;
    apiKeyEnv?: string;
  };
  tools: { include: ToolId[] };
  scope: FsScope;
  sandbox: SandboxMode;
  reasoningEffort?: 'low' | 'medium' | 'high';
  permission?: SandboxMode;
  context: { window: number };
  compaction: {
    enabled: boolean;
    thresholdRatio: number;
    retainRatio: number;
  };
}

export interface AgentsFile {
  version: 1;
  agents: Record<string, Partial<ModeAgentConfig>>;
}
