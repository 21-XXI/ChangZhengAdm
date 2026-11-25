/**
 * 串行执行器。
 *
 * 设计重点是"失败时回灌什么"：
 * 验收失败 → 把**失败的检查项 + 输出尾部**发回同一个 agent 会话，让它只修这一处；
 * 而不是丢弃上下文、把整个节点重跑一遍（那样既贵又容易把已修好的部分改坏）。
 *
 * token 账本挂在节点上：input/output 来自真实 usage，retries 来自验收重试次数。
 */

import type { Agent } from '../../../kernel/agent.ts';
import { Agent as AgentCtor } from '../../../kernel/agent.ts';
import { costOf } from '../../../kernel/pricing.ts';
import type { LlmAdapter } from '../../../kernel/events.ts';
import { buildSystemPrompt } from '../../../kernel/prompt/sections.ts';
import { Session } from '../../../kernel/session.ts';
import type { SessionStore } from '../../../kernel/store.ts';
import { TokenMeter } from '../../../kernel/tokens.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { ToolRegistry } from '../../../kernel/tools/registry.ts';
import type { ToolHooks } from '../../../kernel/tools/pipeline.ts';
import type { HarnessProfile } from '../../core/presets/profile.ts';
import type { Acceptance, AcceptanceRunner } from './acceptance.ts';
import { evaluateAcceptance, renderAcceptanceResult } from './acceptance.ts';
import type { ContextSource, NodeLedger, NodeRun, OrchestratorEvent, Run, TaskGraph, TaskNode } from './types.ts';
import type { McpToolInfo } from '../../mcp/registry.ts';
import { resolveNodeMcpTools } from '../../mcp/catalog.ts';

export interface ExecuteDeps {
  workspace: string;
  store: SessionStore;
  /** 模式默认 agent：节点 role 覆盖它 */
  agent?: HarnessProfile;
  /** @deprecated 旧调用兼容 */
  profiles?: HarnessProfile[];
  createAdapter: (profile: HarnessProfile) => LlmAdapter;
  makeTools: (profile: HarnessProfile) => ToolDef[];
  /** 探测到的环境事实，注入每个节点的系统提示词 */
  envText?: string;
  acceptanceRunner?: AcceptanceRunner;
  hooks?: ToolHooks;
  /** 验收失败后追加几轮修复，默认 2 */
  maxRetries?: number;
  maxStepsPerNode?: number;
  /** 独立分支最多同时跑几个节点（默认 2，1 = 串行） */
  maxParallelNodes?: number;
  onEvent?: (event: OrchestratorEvent) => void;
  /** 外部 agent 执行器（Codex/DSH 节点） */
  runExternal?: (options: {
    backend: string;
    prompt: string;
    cwd: string;
    sandbox: string;
    signal: AbortSignal;
  }) => Promise<{ text: string; exitCode: number }>;
  onRunUpdate?: (run: Run) => void;
  /** 外部指定 run id（Web 服务要用它作为 /api/runs/:id 的键） */
  runId?: string;
  /** orchestrated（默认）或 baseline（单 agent 对照） */
  kind?: Run['kind'];
  /** 外部取消：中断当前节点并停止派发后续节点 */
  signal?: AbortSignal;
  /** 另一份已落盘的运行：断点续跑时恢复节点状态与账本 */
  resume?: Run;
  /** 已知定价时把节点 usage 折算成成本 */
  pricing?: import('../../../kernel/pricing.ts').PricingTable;
  /** 派生这些节点会话的编排会话 id（长程任务用；侧栏据此隐藏内部会话） */
  parentSessionId?: string;
  /** 节点使用的推理强度（跟随发起会话的设置） */
  reasoningEffort?: 'low' | 'medium' | 'high';
  /** 当前可用的 MCP 工具；节点按指令自动匹配，或用 mcpTools 显式覆盖 */
  mcpTools?: McpToolInfo[];
  mcpToolDefs?: (names: string[]) => ToolDef[];
}

function orderNodes(graph: TaskGraph): TaskNode[] {
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const indegree = new Map<string, number>();
  const children = new Map<string, string[]>();

  for (const node of graph.nodes) {
    indegree.set(node.id, node.dependsOn.length);
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) throw new Error(`节点 ${node.id} 依赖了不存在的节点 ${dependency}`);
      children.set(dependency, [...(children.get(dependency) ?? []), node.id]);
    }
  }

  const queue = [...indegree.entries()].filter(([, count]) => count === 0).map(([id]) => id);
  const ordered: TaskNode[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    ordered.push(byId.get(id)!);
    for (const child of children.get(id) ?? []) {
      const next = (indegree.get(child) ?? 0) - 1;
      indegree.set(child, next);
      if (next === 0) queue.push(child);
    }
  }

  if (ordered.length !== graph.nodes.length) {
    throw new Error('任务图存在环，无法确定执行顺序');
  }
  return ordered;
}

function sumUsage(session: Session): { input: number; output: number; steps: number } {
  let input = 0;
  let output = 0;
  let steps = 0;
  for (const event of session.events) {
    if (event.type === 'step/start') steps++;
    if (event.type === 'assistant/message') {
      const usage = event.data.usage as { inputTokens?: number; outputTokens?: number } | undefined;
      input += usage?.inputTokens ?? 0;
      output += usage?.outputTokens ?? 0;
    }
  }
  return { input, output, steps };
}

function extractArtifact(session: Session, maxChars = 3000): string | undefined {
  const messages = session.deriveMessages();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const text = message.content.trim();
    if (!text) continue;
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
  }
  return undefined;
}

const ARTIFACT_TOTAL_CHARS = 6000;

/** 契约里的目标行（没有结构化契约时退回 brief 首行）。 */
function goalLine(brief: string): string {
  const line = brief
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.startsWith('目标：') || item.startsWith('目标:'));
  const text = (line ?? brief.split('\n').find((item) => item.trim()) ?? '').replace(/^目标[：:]\s*/, '');
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function composeInstruction(
  node: TaskNode,
  upstream: NodeRun[],
  acceptanceCount: number,
  profile: HarnessProfile,
  brief: string,
): string {
  const goal = goalLine(brief);
  const parts = [
    ...(goal ? [`## 任务目标\n${goal}`] : []),
    `## 你的角色\n${profile.name}（${profile.role}）${profile.notes ? `：${profile.notes}` : ''}`,
    `## 这一步要做什么\n${node.instruction}`,
  ];

  // 默认行为：把所有上游产物直接给下游，避免"每个节点重新探索一遍"
  const sources: ContextSource[] =
    node.context ?? (upstream.length > 0 ? [{ kind: 'artifact', from: upstream.map((run) => run.nodeId) }] : []);

  const artifacts: string[] = [];
  for (const source of sources) {
    if (source.kind !== 'artifact') continue;
    const limit = source.maxChars ?? 2000;
    for (const id of source.from) {
      const run = upstream.find((item) => item.nodeId === id);
      if (!run?.artifact) continue;
      const text = run.artifact.length > limit ? `${run.artifact.slice(0, limit)}…` : run.artifact;
      artifacts.push(`### 来自 ${id}（${run.title}）\n${text}`);
    }
  }

  if (artifacts.length > 0) {
    const joined = artifacts.join('\n\n').slice(0, ARTIFACT_TOTAL_CHARS);
    parts.push(
      `## 上游产物（已确认的事实，直接用；不要为了同一件事重新探索）\n${joined}`,
    );
  } else if (upstream.length > 0) {
    parts.push(`## 上游已完成\n${upstream.map((run) => `- ${run.nodeId} ${run.title}：${run.status}`).join('\n')}`);
  }

  if (acceptanceCount > 0) {
    parts.push(
      `## 验收要求\n完成后会有脚本判定（${acceptanceCount} 项）。请让它们真的跑通，不要只写"已完成"。`,
    );
  }

  parts.push(
    [
      '## 协作要求',
      '- 上一环节交接的结论是**已确认事实**，直接用；不要为了同一件事重新探索。',
      '- 你的收尾会成为下游节点的输入：只写结论与证据（文件、行号、命令、退出码），不要复述过程。',
      '- 你只做这一步；发现目标本身有问题就写进收尾的"风险"里，不要擅自扩大范围。',
    ].join('\n'),
  );

  parts.push('## 收尾要求\n最后用不超过 200 字列出你**确认的事实**（文件、行号、结论），下游会直接使用，不要复述过程。');
  return parts.join('\n\n');
}

async function runAcceptanceList(
  list: Acceptance[],
  deps: ExecuteDeps,
  signal: AbortSignal,
): Promise<{ passed: boolean; summary: string; results: Array<{ passed: boolean; summary: string }> }> {
  const results: Array<{ passed: boolean; summary: string }> = [];
  for (const acceptance of list) {
    const result = await evaluateAcceptance(acceptance, {
      cwd: deps.workspace,
      runner: deps.acceptanceRunner,
      signal,
    });
    results.push({ passed: result.passed, summary: renderAcceptanceResult(result) });
  }
  return {
    passed: results.every((item) => item.passed),
    summary: results.map((item) => item.summary).join('\n\n'),
    results,
  };
}

function assertTurnSucceeded(agent: Agent, nodeId: string): void {
  const reason = agent.lastTurn?.reason;
  if (!reason || reason.kind === 'complete') return;
  if (reason.kind === 'error') {
    throw new Error(`节点 ${nodeId} 的轮次失败：${reason.message}`);
  }
  throw new Error(`节点 ${nodeId} 的轮次被中断：${reason.reason}`);
}

/**
 * 节点角色解析：节点 role 覆盖模式 agent。没有全局 profile/角色注册表。
 */
function resolveNodeProfile(node: TaskNode, base: HarnessProfile): HarnessProfile {
  const role = node.role ?? {
    name: node.profile ?? node.title,
    tools: base.tools.include,
    scope: base.scope,
    sandbox: base.sandbox,
  };
  return {
    id: `role:${node.id}`,
    name: role.name ?? node.title,
    role: '',
    model: {
      provider: role.model?.provider ?? base.model.provider,
      model: role.model?.model ?? base.model.model,
      baseUrl: base.model.baseUrl,
      apiKeyEnv: base.model.apiKeyEnv,
    },
    tools: { include: role.tools },
    scope: role.scope,
    sandbox: role.sandbox ?? base.sandbox,
    compaction: base.compaction,
    notes: role.notes ?? '',
  };
}

export async function executeGraph(graph: TaskGraph, deps: ExecuteDeps): Promise<Run> {
  const baseAgent = deps.agent ?? deps.profiles?.[0] ?? {
    id: 'agent',
    name: 'agent',
    role: '',
    model: { provider: 'deepseek', model: 'deepseek-chat' },
    tools: { include: ['read', 'write', 'edit', 'glob', 'grep', 'todo', 'shell'] },
    scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
    sandbox: 'workspace-write' as const,
    notes: '',
  };
  const order = orderNodes(graph);
  const maxRetries = deps.maxRetries ?? 2;
  const controller = new AbortController();

  const run: Run = deps.resume
    ? {
        ...deps.resume,
        graph,
        status: 'running',
        nodes: deps.resume.nodes.map((node) => ({ ...node, ledger: { ...node.ledger }, acceptance: [...node.acceptance] })),
        ledger: { ...deps.resume.ledger },
      }
    : {
        id: deps.runId ?? `run_${Date.now().toString(36)}`,
        graphId: graph.id,
        brief: graph.brief,
        status: 'running',
        kind: deps.kind ?? 'orchestrated',
        graph,
        nodes: order.map((node) => ({
          nodeId: node.id,
          title: node.title,
          profile: node.role?.name ?? node.profile ?? node.id,
          status: 'pending',
          acceptance: [],
          ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
        })),
        startedAt: new Date().toISOString(),
        ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
      };
  if (deps.resume) {
    // 崩溃时正在跑的节点重跑；已通过/无需验收的节点保留结果；失败/阻塞的节点重试
    for (const node of run.nodes) {
      if (node.status !== 'passed' && node.status !== 'unverified') {
        node.status = 'pending';
        node.error = undefined;
      }
    }
  }
  const byNodeId = new Map(run.nodes.map((node) => [node.nodeId, node]));
  deps.onEvent?.({ type: 'run-start', runId: run.id, nodes: order.length });
  deps.onRunUpdate?.(run);

  // 外部取消（长程任务里用户按了中断）：中断当前节点的轮次，并让剩余节点直接失败，
  // 而不是"假装它们没跑"。这样账本与运行状态仍然自洽。
  const activeAgents = new Set<Agent>();
  const onAbort = (): void => {
    controller.abort();
    for (const agent of activeAgents) agent.abort('user');
  };
  if (deps.signal?.aborted) controller.abort();
  deps.signal?.addEventListener('abort', onAbort, { once: true });

  const executeNode = async (node: TaskNode): Promise<void> => {
    const record = byNodeId.get(node.id)!;
    // 续跑：已经通过/无需验收的节点直接跳过，保留账本与 artifact
    if (record.status === 'passed' || record.status === 'unverified') return;
    if (controller.signal.aborted) {
      record.status = 'failed';
      record.error = '运行已中断';
      record.endedAt = new Date().toISOString();
      deps.onEvent?.({ type: 'node-end', nodeId: node.id, status: 'failed', ledger: record.ledger });
      return;
    }
    if (node.role?.backend && node.role.backend !== 'llm') {
      record.profile = node.role.name ?? node.id;
      record.status = 'running';
      record.startedAt = new Date().toISOString();
      deps.onEvent?.({ type: 'node-start', nodeId: node.id, title: node.title, profile: record.profile });
      if (!deps.runExternal) {
        record.status = 'failed';
        record.error = `没有加载外部 agent 执行器：${node.role.backend}`;
      } else {
        const maxRetries = deps.maxRetries ?? 2;
        let prompt = `${node.role.notes ?? ''}\n\n${node.instruction}\n\n## 项目目标\n${graph.brief}`.trim();
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          record.acceptance = [];
          try {
            const result = await deps.runExternal({
              backend: node.role.backend,
              prompt,
              cwd: deps.workspace,
              sandbox: node.role.sandbox ?? baseAgent.sandbox ?? 'read-only',
              signal: controller.signal,
            });
            record.artifact = result.text.slice(0, 8000);
            record.ledger.steps = 1;
            record.status = result.exitCode === 0 ? 'passed' : 'failed';
            if (result.exitCode !== 0) record.error = `外部 agent 退出码 ${result.exitCode}`;
            const acceptance = node.acceptance ?? [];
            if (acceptance.length > 0 && deps.acceptanceRunner) {
              let allPassed = true;
              for (const item of acceptance) {
                const checked = await evaluateAcceptance(item, {
                  cwd: deps.workspace,
                  runner: deps.acceptanceRunner,
                  signal: controller.signal,
                });
                record.acceptance.push({
                  passed: checked.passed,
                  summary: checked.checks.map((check) => `${check.ok ? '✓' : '✗'} ${check.name}`).join(' · '),
                });
                if (!checked.passed) allPassed = false;
              }
              if (!allPassed) {
                record.status = 'failed';
                record.error = `验收未通过：${record.acceptance.filter((item) => !item.passed).map((item) => item.summary).join('；')}`;
              }
            }
            if (record.status === 'passed' || attempt >= maxRetries) break;
            record.ledger.retries += 1;
            prompt = `${prompt}\n\n## 上一次失败\n${record.error ?? '验收未通过'}\n请修复后重新完成。`;
          } catch (error) {
            record.status = 'failed';
            record.error = error instanceof Error ? error.message : String(error);
            if (attempt >= maxRetries) break;
          }
        }
      }
      record.endedAt = new Date().toISOString();
      deps.onEvent?.({ type: 'node-end', nodeId: node.id, status: record.status, ledger: record.ledger });
      return;
    }

    const profile = resolveNodeProfile(node, baseAgent);
    record.profile = profile.name;

    // 依赖失败则阻塞，不浪费 token
    const failedDependency = node.dependsOn.find((dependency) => {
      const status = byNodeId.get(dependency)?.status;
      return status !== 'passed' && status !== 'unverified';
    });
    if (failedDependency) {
      record.status = 'blocked';
      record.error = `上游 ${failedDependency} 未通过`;
      deps.onEvent?.({ type: 'node-end', nodeId: node.id, status: 'blocked', ledger: record.ledger });
      return;
    }

    record.status = 'running';
    record.startedAt = new Date().toISOString();
    deps.onEvent?.({ type: 'node-start', nodeId: node.id, title: node.title, profile: profile.id });

    const mcpNames = resolveNodeMcpTools(node, graph.brief, deps.mcpTools ?? []);
    const tools = deps.makeTools(profile);
    const seenToolNames = new Set(tools.map((tool) => tool.name));
    for (const tool of deps.mcpToolDefs?.(mcpNames) ?? []) {
      if (seenToolNames.has(tool.name)) continue; // 与内置重名时内置优先
      seenToolNames.add(tool.name);
      tools.push(tool);
    }
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);

    const session = Session.create(deps.store, {
      cwd: deps.workspace,
      model: profile.model.model,
      internal: true,
      parentSessionId: deps.parentSessionId,
    });
    record.sessionId = session.id;
    session.append('system/message', {
      content: buildSystemPrompt({
        cwd: deps.workspace,
        model: profile.model.model,
        toolNames: tools.map((tool) => tool.name),
        sessionCreatedAt: session.meta.createdAt,
        envText: deps.envText,
        roleNotes: profile.notes,
      }),
    });
    session.flush(true);

    const agent: Agent = new AgentCtor({
      session,
      registry,
      llm: deps.createAdapter(profile),
      model: profile.model.model,
      maxSteps: deps.maxStepsPerNode ?? profile.budget?.maxSteps ?? 40,
      budget: profile.budget
        ? { maxTokens: profile.budget.maxTokens, maxCostUsd: profile.budget.maxCostUsd }
        : undefined,
      pricing: deps.pricing,
      reasoningEffort: deps.reasoningEffort,
      compaction: profile.compaction
        ? { enabled: true, contextWindow: 64_000, thresholdRatio: 0.75, retainRatio: 0.16, ...profile.compaction }
        : undefined,
      hooks: deps.hooks,
      meter: new TokenMeter(),
      onText: (delta) => deps.onEvent?.({ type: 'node-text', nodeId: node.id, delta }),
      onToolResult: (result) =>
        deps.onEvent?.({ type: 'node-tool', nodeId: node.id, name: result.name, isError: result.isError }),
    });
    activeAgents.add(agent);

    const upstream = node.dependsOn.map((dependency) => byNodeId.get(dependency)!);
    // 节点没写验收时，回落到 profile 上的 acceptance。
    // 配置台里能编辑 profile.acceptance，如果这里不读，那个字段就是骗人的。
    const acceptanceList = node.acceptance?.length ? node.acceptance : (profile.acceptance ?? []);
    try {
      await agent.send(composeInstruction(node, upstream, acceptanceList.length, profile, graph.brief));
      await agent.waitIdle();
      // 轮次失败（没 key、模型报错、被中断）必须显式失败，
      // 否则节点会显示成"没设验收 = 没事发生"，这是最危险的静默错误
      assertTurnSucceeded(agent, node.id);
      record.artifact = extractArtifact(session);

      let attempts = 0;
      for (;;) {
        if (acceptanceList.length === 0) {
          record.status = 'unverified';
          break;
        }
        const outcome = await runAcceptanceList(acceptanceList, deps, controller.signal);
        record.acceptance = outcome.results;
        deps.onEvent?.({ type: 'acceptance', nodeId: node.id, passed: outcome.passed, summary: outcome.summary });

        if (outcome.passed) {
          record.status = 'passed';
          break;
        }
        if (attempts >= maxRetries) {
          record.status = 'failed';
          record.error = '验收未通过（已达重试上限）';
          break;
        }
        attempts++;
        record.ledger.retries = attempts;
        deps.onEvent?.({ type: 'retry', nodeId: node.id, attempt: attempts, reason: '验收失败' });
        // 只回灌失败项，不重跑整节点
        await agent.send(
          [
            '验收没有通过。以下是具体的失败项与输出尾部，请只修这些问题，不要重做整个任务：',
            '',
            outcome.summary,
          ].join('\n'),
        );
        await agent.waitIdle();
        assertTurnSucceeded(agent, node.id);
      }
    } catch (err) {
      record.status = 'failed';
      record.error = err instanceof Error ? err.message : String(err);
    }
    activeAgents.delete(agent);

    const usage = sumUsage(session);
    record.artifact = record.artifact ?? extractArtifact(session);
    record.ledger = {
      inputTokens: usage.input,
      outputTokens: usage.output,
      steps: usage.steps,
      retries: record.ledger.retries,
    };
    if (deps.pricing) {
      const cost = costOf(deps.pricing, profile.model.model, { input: usage.input, output: usage.output });
      if (cost.usd !== null) record.ledger.costUsd = cost.usd;
    }
    record.endedAt = new Date().toISOString();
    deps.onEvent?.({ type: 'node-end', nodeId: node.id, status: record.status, ledger: record.ledger });

    run.ledger.inputTokens += record.ledger.inputTokens;
    run.ledger.outputTokens += record.ledger.outputTokens;
    run.ledger.steps += record.ledger.steps;
    run.ledger.retries += record.ledger.retries;
    if (record.ledger.costUsd !== undefined) {
      run.ledger.costUsd = (run.ledger.costUsd ?? 0) + record.ledger.costUsd;
    }
    deps.onRunUpdate?.(run);
  };

  const envParallel = Number(process.env.HARNESS_MAX_PARALLEL_NODES ?? 2);
  const maxParallelNodes = Math.max(
    1,
    Math.min(8, deps.maxParallelNodes ?? (Number.isFinite(envParallel) && envParallel > 0 ? envParallel : 2)),
  );
  const finished = new Set<string>();
  const runningNodes = new Set<string>();
  const running = new Set<Promise<void>>();
  for (const node of order) {
    const status = byNodeId.get(node.id)!.status;
    if (status === 'passed' || status === 'unverified') finished.add(node.id);
  }

  while (finished.size < order.length) {
    for (const node of order) {
      if (finished.has(node.id) || runningNodes.has(node.id)) continue;
      if (runningNodes.size >= maxParallelNodes) break;
      if (!node.dependsOn.every((dependency) => finished.has(dependency))) continue;
      runningNodes.add(node.id);
      let task: Promise<void>;
      task = executeNode(node).finally(() => {
        runningNodes.delete(node.id);
        finished.add(node.id);
        running.delete(task);
      });
      running.add(task);
    }
    if (running.size === 0) {
      // 无环图理论上不会走到这里；兜底避免死循环
      for (const node of order) {
        if (finished.has(node.id)) continue;
        const record = byNodeId.get(node.id)!;
        record.status = 'failed';
        record.error = '依赖无法满足';
        finished.add(node.id);
      }
      break;
    }
    await Promise.race(running);
  }
  run.status = run.nodes.every((node) => node.status === 'passed' || node.status === 'unverified')
    ? 'completed'
    : 'failed';
  run.endedAt = new Date().toISOString();
  deps.signal?.removeEventListener('abort', onAbort);
  deps.onEvent?.({ type: 'run-end', runId: run.id, status: run.status, ledger: run.ledger });
  deps.onRunUpdate?.(run);
  return run;
}

