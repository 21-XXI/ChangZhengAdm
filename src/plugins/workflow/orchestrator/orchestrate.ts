/**
 * 长程任务的编排工具：把"对话"接到任务图上。
 *
 * - `task_plan`：系统 agent 把对话里对齐出来的目标拆成任务图，写进会话级任务文件。
 *   角色用内建默认角色（implement / verify / review），用户不需要先配 profile。
 * - `task_run`：执行当前任务图。长程任务不设 token 上下限，只记录账本。
 * - `task_status`：读回当前任务摘要，便于模型或用户追问。
 *
 * 进度直接写进编排会话的 `mode/progress` 事件——聊天里因此能实时看到节点开始/验收/结束，
 * 而任务视图读同一份 `.harness/tasks/<session>.json`。
 */

import type { LlmAdapter } from '../../../kernel/events.ts';
import { HarnessError } from '../../../kernel/ids.ts';
import type { Session } from '../../../kernel/session.ts';
import type { SessionStore } from '../../../kernel/store.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';
import type { ToolHooks } from '../../../kernel/tools/pipeline.ts';
import type { AcceptanceRunner } from './acceptance.ts';
import type { HarnessProfile } from '../../core/presets/profile.ts';
import type { ProjectEnv } from '../../core/environment/probe.ts';
import type { McpToolInfo } from '../../mcp/registry.ts';
import { executeGraph } from './execute.ts';
import type { OrchestratorEvent, Run } from './types.ts';
import { planGraph } from './plan.ts';
import type { RunStore } from './store.ts';
import { loadTask, saveTask, taskRelativePath, updateTask } from './tasks.ts';

export interface OrchestrationDeps {
  session: Session;
  workspace: string;
  store: SessionStore;
  agent?: () => HarnessProfile;
  /** @deprecated 旧调用兼容 */
  profiles?: () => HarnessProfile[];
  llm: LlmAdapter;
  model: string;
  env: ProjectEnv;
  envText?: string;
  createAdapter: (profile: HarnessProfile) => LlmAdapter;
  makeTools: (profile: HarnessProfile) => ToolDef[];
  acceptanceRunner?: AcceptanceRunner;
  hooks?: ToolHooks;
  reasoningEffort?: 'low' | 'medium' | 'high';
  getReasoningEffort?: () => 'low' | 'medium' | 'high' | undefined;
  mcpTools?: McpToolInfo[];
  mcpToolDefs?: (names: string[]) => ToolDef[];
  runStore?: RunStore;
}

function currentTurn(session: Session): number {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events[i];
    if (event.type === 'turn/start') return Number(event.data.turn) || 1;
  }
  return 1;
}

function lastUserText(session: Session): string {
  for (let i = session.events.length - 1; i >= 0; i--) {
    const event = session.events[i];
    if (event.type === 'user/message') return String(event.data.content ?? '').trim();
  }
  return '';
}

function workflowText(run: Run): string {
  const lines = [`运行 ${run.id} · ${run.status}`];
  for (const node of run.nodes) {
    const acceptance = node.acceptance.length > 0
      ? ` · 验收 ${node.acceptance.filter((item) => item.passed).length}/${node.acceptance.length}`
      : '';
    lines.push(
      `- ${node.nodeId} ${node.profile} · ${node.status}${acceptance} · ` +
        `in ${node.ledger.inputTokens} / out ${node.ledger.outputTokens} · steps ${node.ledger.steps}`,
    );
  }
  lines.push(`账本：in ${run.ledger.inputTokens} / out ${run.ledger.outputTokens} · steps ${run.ledger.steps} · retries ${run.ledger.retries}`);
  const failed = run.nodes.filter((node) => node.status === 'failed' || node.status === 'blocked');
  if (failed.length > 0) {
    lines.push(`失败：${failed.map((node) => `${node.nodeId}（${node.error ?? node.status}）`).join('；')}`);
  }
  return lines.join('\n');
}

/** 把执行事件折成聊天里的进度行；不记录 node-text，避免把整段输出塞进进度事件。 */
function progressFromEvent(event: OrchestratorEvent): { phase: 'run'; kind: string; text: string; nodeId?: string; status?: string; ledger?: unknown } | null {
  switch (event.type) {
    case 'node-start':
      return { phase: 'run', kind: 'node-start', nodeId: event.nodeId, text: `▶ ${event.nodeId} ${event.title} [${event.profile}]` };
    case 'acceptance':
      return { phase: 'run', kind: 'acceptance', nodeId: event.nodeId, text: `${event.passed ? '✓ 验收通过' : '✗ 验收未通过'} · ${event.nodeId}` };
    case 'retry':
      return { phase: 'run', kind: 'retry', nodeId: event.nodeId, text: `↻ ${event.nodeId} 第 ${event.attempt} 次修复（${event.reason}）` };
    case 'node-end':
      return {
        phase: 'run',
        kind: 'node-end',
        nodeId: event.nodeId,
        status: event.status,
        ledger: event.ledger,
        text:
          `→ ${event.nodeId} ${event.status} · in ${event.ledger.inputTokens} / out ${event.ledger.outputTokens}` +
          ` · steps ${event.ledger.steps} · retries ${event.ledger.retries}`,
      };
    default:
      return null;
  }
}

export function createOrchestrationTools(deps: OrchestrationDeps): ToolDef[] {
  const taskPlan = defineTool<{ brief?: string; note?: string }>({
    name: 'task_plan',
    description: [
      '把对话里对齐好的目标拆成任务图（角色 + 依赖 + 验收），写进当前对话的任务文件。',
      '角色使用内建默认角色：implement（动手）/ verify（脚本验证）/ review（只读审核）；不需要用户先配置。',
      '只在目标已经足够清楚时调用；不清楚就先在对话里问。调用后用一句话汇报节点与角色，等待用户确认再 task_run。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        brief: { type: 'string', description: '一句话目标（可省略，默认取最近一条用户消息）' },
        note: { type: 'string', description: '给计划器的补充约束（可省略）' },
      },
    },
    isConcurrencySafe: () => false,
    async run(args, ctx) {
      const brief = (args.brief ?? lastUserText(deps.session)).trim();
      if (!brief) throw new HarnessError('TASK_BRIEF_EMPTY', '还没有可编排的目标：先在对话里说明要做什么');
      const agent = deps.agent?.() ?? deps.profiles?.()[0] ?? {
        id: 'agent', name: 'agent', role: '',
        model: { provider: 'deepseek', model: 'deepseek-chat' },
        tools: { include: ['read', 'write', 'edit', 'glob', 'grep', 'todo', 'shell'] },
        scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
        sandbox: 'workspace-write' as const, notes: '',
      };
      const planned = await planGraph({
        brief: args.note ? `${brief}\n\n补充约束：${args.note}` : brief,
        llm: deps.llm,
        model: deps.model,
        agent,
        env: deps.env,
        signal: ctx.signal,
        reasoningEffort: deps.getReasoningEffort?.() ?? deps.reasoningEffort,
        // 长程任务总是走计划器：即使是一句话目标，也先有角色与验收
        singleNodeChars: 0,
      });
      const saved = saveTask(deps.workspace, {
        sessionId: deps.session.id,
        graph: planned.graph,
        status: 'planned',
      });
      const turn = currentTurn(deps.session);
      deps.session.append('mode/graph', { turn, graph: planned.graph, path: saved.path });
      deps.session.flush();
      return {
        path: saved.path,
        brief: planned.graph.brief,
        nodes: planned.graph.nodes.map((node) => ({
          id: node.id,
          title: node.title,
          profile: node.role.name ?? node.id,
          dependsOn: node.dependsOn,
          acceptance: node.acceptance?.length ?? 0,
        })),
      };
    },
    render(_args, value) {
      const v = value as { path: string; brief: string; nodes: Array<{ id: string; profile: string; title: string; dependsOn: string[]; acceptance: number }> };
      const lines = v.nodes.map((node) => {
        const deps = node.dependsOn.length ? ` ← ${node.dependsOn.join(',')}` : '';
        const acceptance = node.acceptance ? ` · 验收 ${node.acceptance}` : '';
        return `- ${node.id} [${node.profile}] ${node.title}${deps}${acceptance}`;
      });
      return `已编排 ${v.nodes.length} 个角色（${v.path}）：\n${lines.join('\n')}\n需要调整就在任务视图里点角色；确认后运行。`;
    },
  });

  const taskRun = defineTool<{ path?: string }>({
    name: 'task_run',
    description: [
      '执行当前对话的任务图（先 task_plan）。每个节点一个新会话，逐节点过验收，账本记录在运行里。',
      '长程任务不设 token 上下限，只记录用量；执行过程会以进度行的形式出现在对话里。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '任务文件路径；省略时用当前对话最近一次 task_plan 的结果' },
      },
    },
    // 任务可能跑很久：不设工具超时；并发写文件不安全
    timeoutMs: 0,
    isConcurrencySafe: () => false,
    async run(args, ctx) {
      const task = loadTask(deps.workspace, deps.session.id);
      if (!task) throw new HarnessError('TASK_NOT_FOUND', '还没有任务图：先调用 task_plan 编排角色');
      const runId = `run_${Date.now().toString(36)}`;
      const runStore = deps.runStore;
      let persisted = false;
      const turn = currentTurn(deps.session);
      const run = await executeGraph(task.graph, {
        workspace: deps.workspace,
        store: deps.store,
        agent: deps.agent?.() ?? deps.profiles?.()[0],
        createAdapter: deps.createAdapter,
        makeTools: deps.makeTools,
        envText: deps.envText,
        hooks: deps.hooks,
        acceptanceRunner: deps.acceptanceRunner,
        maxRetries: 1,
        maxStepsPerNode: 200,
        reasoningEffort: deps.getReasoningEffort?.() ?? deps.reasoningEffort,
        mcpTools: deps.mcpTools,
        mcpToolDefs: deps.mcpToolDefs,
        runId,
        parentSessionId: deps.session.id,
        signal: ctx.signal,
        onEvent: (event) => {
          const progress = progressFromEvent(event);
          if (progress) deps.session.append('mode/progress', { turn, ...progress });
        },
        onRunUpdate: (current) => {
          try {
            runStore?.save(current);
            persisted = Boolean(runStore);
          } catch {
            // 落盘失败不阻断执行；报告里不谎称有运行文件
          }
        },
      });
      updateTask(deps.workspace, deps.session.id, { runId: run.id, status: run.status });
      deps.session.append('mode/run', { turn, run, path: args.path ?? task.path });
      deps.session.flush();
      return { runId: run.id, status: run.status, ledger: run.ledger, persisted, path: task.path, nodes: run.nodes.length };
    },
    render(_args, value) {
      const v = value as { runId: string; status: string; ledger: { inputTokens: number; outputTokens: number; steps: number; retries: number }; persisted: boolean; path: string; nodes: number };
      return [
        `运行 ${v.runId} · ${v.status} · ${v.nodes} 个角色`,
        `账本：in ${v.ledger.inputTokens} / out ${v.ledger.outputTokens} · steps ${v.ledger.steps} · retries ${v.ledger.retries}`,
        v.persisted ? `运行记录：.harness/runs/${v.runId}.json` : '运行记录未落盘（只读工作区）',
        `任务：${v.path}`,
      ].join('\n');
    },
  });

  const taskStatus = defineTool<Record<string, never>>({
    name: 'task_status',
    description: '读回当前对话的任务图：角色、依赖、验收、最近运行状态。',
    parameters: { type: 'object', properties: {} },
    isConcurrencySafe: () => true,
    async run() {
      const task = loadTask(deps.workspace, deps.session.id);
      if (!task) return { exists: false, path: taskRelativePath(deps.session.id) };
      return {
        exists: true,
        path: task.path,
        status: task.status,
        runId: task.runId,
        brief: task.graph.brief,
        nodes: task.graph.nodes.map((node) => ({
          id: node.id,
          title: node.title,
          profile: node.role.name ?? node.id,
          dependsOn: node.dependsOn,
          acceptance: node.acceptance?.length ?? 0,
        })),
      };
    },
    render(_args, value) {
      const v = value as { exists: boolean; path: string; status?: string; runId?: string; brief?: string; nodes?: Array<{ id: string; profile: string; title: string; dependsOn: string[] }> };
      if (!v.exists) return `还没有任务图（${v.path}）`;
      const lines = (v.nodes ?? []).map((node) => `- ${node.id} [${node.profile}] ${node.title}${node.dependsOn.length ? ` ← ${node.dependsOn.join(',')}` : ''}`);
      return [`任务：${v.brief ?? ''}`, `状态：${v.status ?? 'planned'}${v.runId ? ` · ${v.runId}` : ''}`, ...lines].join('\n');
    },
  });

  return [taskPlan, taskRun, taskStatus];
}

