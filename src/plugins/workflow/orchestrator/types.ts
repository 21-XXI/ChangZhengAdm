/**
 * 编排器的数据模型。
 *
 * 三个对象，职责很硬：
 * - brief：人和 agent 对齐出来的"这个项目要做什么"（只写一次，所有节点共享）
 * - graph：任务图。每个节点绑定一个 profile（工具菜单/边界/模型）和验收口径
 * - run：一次执行记录。**token 账本和重试次数挂在节点上** —— 没有它就无法证明"省没省"
 */

import type { Acceptance } from './acceptance.ts';
import type { FsScope } from '../../../kernel/scope.ts';
import type { ToolId } from '../../core/presets/profile.ts';
import type { SandboxMode } from '../../core/sandbox/types.ts';

/**
 * 节点可以从哪里取上下文。
 *
 * artifact = 上游节点的"确认事实"（它收尾时的那段话）。
 * 这是治"每个节点重新探索一遍"的关键：下游读产物，而不是重新 grep。
 */
export interface ArtifactSource {
  kind: 'artifact';
  from: string[];
  maxChars?: number;
}

export type ContextSource = ArtifactSource;

/**
 * 节点级角色：只属于这个任务节点，不是全局注册角色。
 */
export interface RoleSpec {
  name?: string;
  /** 执行后端：缺省 llm；codex/dsh 为外部 agent */
  backend?: string;
  tools: ToolId[];
  scope: FsScope;
  model?: { provider?: string; model?: string };
  sandbox?: SandboxMode;
  notes?: string;
  /** 本角色显式启用的 MCP 工具全名；缺省按任务自动匹配 */
  mcpTools?: string[];
}

export interface TaskNode {
  id: string;
  title: string;
  /** 旧图迁移字段：只读，新图不再写；运行时以 role 为准 */
  profile?: string;
  /** 这个节点自己的执行配置（由计划器生成，可在任务视图编辑） */
  role: RoleSpec;
  /** 给 agent 的具体指令（简短！它不需要知道整个项目，只需要知道自己这一步） */
  instruction: string;
  dependsOn: string[];
  acceptance?: Acceptance[];
  /** 不写时的默认行为：自动注入全部 dependsOn 节点的 artifact */
  context?: ContextSource[];
  /** 本节点显式启用的 MCP 工具全名；缺省按任务自动匹配，空数组 = 显式不用 */
  mcpTools?: string[];
}

export interface TaskGraph {
  id: string;
  /** 项目对齐结论；作为所有节点共享的稳定前缀 */
  brief: string;
  nodes: TaskNode[];
}

export type NodeStatus = 'pending' | 'running' | 'passed' | 'failed' | 'unverified' | 'blocked';

export interface NodeLedger {
  inputTokens: number;
  outputTokens: number;
  /** 因验收失败而追加的轮次；交付模式的目标是 0 */
  retries: number;
  steps: number;
  /** 已知定价时的美元成本；没有价格就不填，避免假装免费 */
  costUsd?: number;
}

export interface NodeRun {
  nodeId: string;
  title: string;
  profile: string;
  status: NodeStatus;
  sessionId?: string;
  acceptance: Array<{ passed: boolean; summary: string }>;
  ledger: NodeLedger;
  /** 这个节点留给下游的"确认事实"（收尾那段话，已截断） */
  artifact?: string;
  error?: string;
  startedAt?: string;
  endedAt?: string;
}

export interface Run {
  id: string;
  graphId: string;
  brief: string;
  status: 'running' | 'completed' | 'failed';
  /** orchestrated = 多节点编排；baseline = 单 agent 反事实对照 */
  kind?: 'orchestrated' | 'baseline';
  /** 执行用的任务图快照：让历史运行自描述，也是基线复现的依据 */
  graph?: TaskGraph;
  nodes: NodeRun[];
  startedAt: string;
  endedAt?: string;
  ledger: NodeLedger;
}

export type OrchestratorEvent =
  | { type: 'run-start'; runId: string; nodes: number }
  | { type: 'node-start'; nodeId: string; title: string; profile: string }
  | { type: 'node-text'; nodeId: string; delta: string }
  | { type: 'node-tool'; nodeId: string; name: string; isError?: boolean }
  | { type: 'acceptance'; nodeId: string; passed: boolean; summary: string }
  | { type: 'retry'; nodeId: string; attempt: number; reason: string }
  | { type: 'node-end'; nodeId: string; status: NodeStatus; ledger: NodeLedger }
  | { type: 'run-end'; runId: string; status: Run['status']; ledger: NodeLedger };

