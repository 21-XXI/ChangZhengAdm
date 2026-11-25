/**
 * 长程任务：默认系统 agent + 编排工具（task_plan / task_run）。
 *
 * 重点不是"模型聪不聪明"，而是结构：
 * - 没有 profiles.json 也有内建角色；
 * - task_plan 产出会话级任务文件与 mode/graph 事件；
 * - task_run 执行任务、写账本与进度事件，且**不设 token 上下限**；
 * - 节点的审批走会话 hooks（有审批通道就弹窗，没有才拒绝）；
 * - 节点 role 覆盖只影响该节点，不改全局 profile。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Agent } from '../src/kernel/agent.ts';
import { createApprovalHooks } from '../src/kernel/approvals.ts';
import type { LlmRequest, StreamChunk } from '../src/kernel/events.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { defineTool, ToolRegistry } from '../src/kernel/tools/registry.ts';
import { ensureWorkspace } from '../src/kernel/workspace.ts';
import type { AcceptanceRunner } from '../src/plugins/workflow/orchestrator/acceptance.ts';
import { AgentStore } from '../src/plugins/core/agents/store.ts';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { executeGraph } from '../src/plugins/workflow/orchestrator/execute.ts';
import { RunStore } from '../src/plugins/workflow/orchestrator/store.ts';
import { loadTask } from '../src/plugins/workflow/orchestrator/tasks.ts';
import type { TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';
import { createOrchestrationTools } from '../src/plugins/workflow/orchestrator/orchestrate.ts';
import { createAskUserTool } from '../src/plugins/core/ask/ask.ts';

const root = join(process.cwd(), '.harness', 'test-long-horizon');
mkdirSync(root, { recursive: true });
const mockAgent = new AgentStore(join(root, 'agent-fixture'), 'mock').profile('long-horizon');

const env = {
  os: 'win32',
  arch: 'x64',
  shell: { kind: 'pwsh' as const },
  packageManager: 'pnpm',
  testCommand: 'pnpm test',
  inGit: true,
  languages: ['typescript'],
  probes: [],
};

const passRunner: AcceptanceRunner = {
  async run() {
    return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
  },
};

const graphJson = JSON.stringify({
  nodes: [
    {
      id: 'n1',
      title: '实现',
      profile: 'implement',
      instruction: '改代码',
      dependsOn: [],
      acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
    },
    {
      id: 'n2',
      title: '验证',
      profile: 'verify',
      instruction: '跑测试',
      dependsOn: ['n1'],
      acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
    },
  ],
});

function textChunks(text: string, usage?: { input: number; output: number }): StreamChunk[] {
  return [
    { kind: 'text', delta: text },
    ...(usage ? [{ kind: 'usage' as const, input: usage.input, output: usage.output }] : []),
    { kind: 'finish', reason: 'stop' },
  ];
}

test('task_plan：产出会话级任务文件与 mode/graph；不要求外部 profile', async () => {
  const dir = mkdtempSync(join(root, 'plan-'));
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));
  const session = Session.create(store, { cwd: workspace.path, model: 'mock' });
  const adapter = new MockAdapter((req: LlmRequest) => {
    const system = req.messages.find((message) => message.role === 'system')?.content ?? '';
    return textChunks(system.includes('任务编排器') ? graphJson : '节点完成');
  });
  const [plan] = createOrchestrationTools({
    session,
    workspace: workspace.path,
    store,
    profiles: () => [mockAgent],
    llm: adapter,
    model: 'mock',
    env,
    createAdapter: () => adapter,
    makeTools: () => [],
    acceptanceRunner: passRunner,
  });

  const value = (await plan.run({ brief: '把默认 deny 补上' }, {
    signal: new AbortController().signal,
    sessionId: session.id,
    cwd: workspace.path,
    callId: 'c1',
  })) as { path: string; nodes: Array<{ id: string; profile: string }> };

  assert.equal(value.nodes.length, 2);
  assert.ok(existsSync(join(workspace.path, value.path)));
  const task = loadTask(workspace.path, session.id);
  assert.equal(task?.graph.nodes[0].id, 'n1');
  assert.equal(task?.status, 'planned');
  assert.ok(session.events.some((event) => event.type === 'mode/graph'));
});

test('task_run：执行角色、写账本/运行记录/进度事件；不设 token 上限', async () => {
  const dir = mkdtempSync(join(root, 'run-'));
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));
  const runStore = new RunStore(join(dir, '.harness', 'runs'));
  const session = Session.create(store, { cwd: workspace.path, model: 'mock' });
  const adapter = new MockAdapter((req: LlmRequest) => {
    const system = req.messages.find((message) => message.role === 'system')?.content ?? '';
    if (system.includes('任务编排器')) return textChunks(graphJson);
    return [{ kind: 'text', delta: '节点完成' }, { kind: 'usage', input: 30, output: 7 }, { kind: 'finish', reason: 'stop' }];
  });
  const tools = createOrchestrationTools({
    session,
    workspace: workspace.path,
    store,
    profiles: () => [mockAgent].map((profile) => ({
      ...profile,
      // 旧字段故意保留：执行器已经不再读 maxInputTokens
      budget: { maxSteps: 1, maxInputTokens: 1 } as { maxSteps: number },
    })),
    llm: adapter,
    model: 'mock',
    env,
    createAdapter: () => adapter,
    makeTools: () => [],
    acceptanceRunner: passRunner,
    runStore,
  });
  const plan = tools.find((tool) => tool.name === 'task_plan')!;
  const run = tools.find((tool) => tool.name === 'task_run')!;
  const ctx = { signal: new AbortController().signal, sessionId: session.id, cwd: workspace.path, callId: 'c1' };

  await plan.run({ brief: '补 deny' }, ctx);
  const value = (await run.run({}, ctx)) as { runId: string; status: string; ledger: { inputTokens: number; outputTokens: number; steps: number } };

  assert.equal(value.status, 'completed');
  assert.ok(value.ledger.inputTokens > 0 && value.ledger.outputTokens > 0);
  assert.ok(value.ledger.steps >= 2, '不设 token 上限时不应在第一步就被掐断');
  assert.ok(existsSync(join(workspace.path, '.harness', 'runs', `${value.runId}.json`)));
  assert.equal(loadTask(workspace.path, session.id)?.runId, value.runId);
  assert.ok(session.events.some((event) => event.type === 'mode/progress'));
  assert.ok(session.events.some((event) => event.type === 'mode/run'));
});

test('role 覆盖：节点内联工具/边界/名字生效，不要求全局 profile', async () => {
  const dir = mkdtempSync(join(root, 'role-'));
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));
  const seen: HarnessProfile[] = [];
  const graph: TaskGraph = {
    id: 'g1',
    brief: 'x',
    nodes: [
      {
        id: 'n1',
        title: '自定义角色',
        profile: 'ghost',
        role: { name: '只读检查员', tools: ['read', 'grep'], scope: { read: ['src/**'], write: [] } },
        instruction: 'x',
        dependsOn: [],
      },
    ],
  };
  const adapter = new MockAdapter(() => textChunks('完成'));
  const run = await executeGraph(graph, {
    workspace: workspace.path,
    store,
    profiles: [],
    createAdapter: () => adapter,
    makeTools: (profile) => {
      seen.push(profile);
      return [];
    },
  });

  assert.equal(seen[0].name, '只读检查员');
  assert.deepEqual(seen[0].tools.include, ['read', 'grep']);
  assert.deepEqual(seen[0].scope.read, ['src/**']);
  assert.equal(run.nodes[0].status, 'unverified');
});

test('角色 MCP：按节点指令自动匹配；节点 mcpTools 显式覆盖', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'mcp-')));
  const infos = [
    { name: 'browser__screenshot', server: 'browser', originalName: 'screenshot', description: '打开网页并截图' },
    { name: 'db__query', server: 'db', originalName: 'query', description: 'Run SQL against the database' },
  ];
  const graphs = [
    { id: 'g1', brief: '演示', nodes: [{ id: 'n1', title: '前端验收', profile: 'p', instruction: '用浏览器截图', dependsOn: [] }] },
    { id: 'g2', brief: '演示', nodes: [{
      id: 'n1', title: '查库', profile: 'p', instruction: '用浏览器截图', dependsOn: [], mcpTools: ['db__query'],
    }] },
  ] as unknown as TaskGraph[];
  const profiles: HarnessProfile[] = [{
    id: 'p', name: 'p', role: 'p', model: { provider: 'mock', model: 'mock' },
    tools: { include: ['read'] }, scope: { read: ['**'], write: [] },
  }];

  const selected: string[][] = [];
  for (const graph of graphs) {
    await executeGraph(graph, {
      workspace: process.cwd(),
      store,
      profiles,
      createAdapter: () => new MockAdapter(() => textChunks('完成')),
      makeTools: () => [],
      mcpTools: infos,
      mcpToolDefs: (names) => {
        selected.push(names);
        return [];
      },
    });
  }

  assert.deepEqual(selected[0], ['browser__screenshot'], '按指令自动匹配 MCP');
  assert.deepEqual(selected[1], ['db__query'], '节点显式 mcpTools 覆盖自动匹配');
});

test('没有 token 上限：即使 profile 写了 maxInputTokens 也不掐断，账本照记', async () => {
  let calls = 0;
  const adapter = new MockAdapter(() => {
    calls++;
    if (calls === 1) {
      return [
        { kind: 'tool-call', index: 0, id: 'c1', name: 'ping', argumentsDelta: '{}' },
        { kind: 'usage', input: 10, output: 1 },
        { kind: 'finish', reason: 'tool-calls' },
      ];
    }
    return [{ kind: 'text', delta: '完成' }, { kind: 'usage', input: 10, output: 1 }, { kind: 'finish', reason: 'stop' }];
  });

  const profiles: HarnessProfile[] = [
    {
      id: 'p', name: 'p', role: 'p',
      model: { provider: 'mock', model: 'mock' },
      tools: { include: ['read'] },
      scope: { read: ['**'], write: [] },
      budget: { maxSteps: 10, maxInputTokens: 1 } as { maxSteps: number },
    },
  ];
  const registryTool = defineTool({
    name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} },
    isConcurrencySafe: () => true, run: async () => ({ ok: true }),
  });
  const graph = { id: 'g', brief: 'x', nodes: [{ id: 'n1', title: 'n', profile: 'p', instruction: 'x', dependsOn: [] }] } as unknown as TaskGraph;
  const store = new SessionStore(mkdtempSync(join(root, 'nolimit-')));

  const run = await executeGraph(graph, {
    workspace: process.cwd(), store, profiles, createAdapter: () => adapter, makeTools: () => [registryTool],
  });

  assert.ok(run.nodes[0].ledger.steps >= 2, '10 > 1 的输入不应触发任何闸门');
  assert.ok(run.nodes[0].ledger.inputTokens >= 20);
});

test('节点审批：需要批准的工具走传入的会话 hooks（ask），而不是硬拒绝', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'approval-')));
  const hits: string[] = [];
  const danger = defineTool({
    name: 'danger',
    description: '需要审批',
    parameters: { type: 'object', properties: {} },
    requiresApproval: true,
    run: async () => ({ ran: true }),
  });
  let step = 0;
  const adapter = new MockAdapter(() => {
    step++;
    if (step === 1) {
      return [
        { kind: 'tool-call', index: 0, id: 'danger_1', name: 'danger', argumentsDelta: '{}' },
        { kind: 'finish', reason: 'tool-calls' },
      ];
    }
    return textChunks('完成');
  });
  const hooks = createApprovalHooks({
    policy: 'ask',
    handler: async (request) => {
      hits.push(request.callId);
      return 'allowed-once';
    },
  });
  const graph = {
    id: 'g', brief: 'x',
    nodes: [{ id: 'n1', title: 'n', profile: 'p', instruction: 'x', dependsOn: [] }],
  } as unknown as TaskGraph;
  const profiles: HarnessProfile[] = [{
    id: 'p', name: 'p', role: 'p',
    model: { provider: 'mock', model: 'mock' },
    tools: { include: ['read'] },
    scope: { read: ['**'], write: [] },
  }];

  const run = await executeGraph(graph, {
    workspace: process.cwd(),
    store,
    profiles,
    createAdapter: () => adapter,
    makeTools: () => [danger],
    hooks,
  });

  assert.deepEqual(hits, ['danger_1'], '节点里的审批请求必须冒泡到会话 hooks');
  const result = run.nodes[0];
  assert.equal(result.status, 'unverified');
});

test('ask_user：询问框的回答会变成模型可读的文本', async () => {
  const tool = createAskUserTool(async () => ({ selected: ['只修 bug'], answer: '不要顺手重构' }));
  const value = (await tool.run({ question: '做到哪一步？', options: [{ label: '只修 bug' }] }, {
    signal: new AbortController().signal,
    sessionId: 's',
    cwd: process.cwd(),
    callId: 'c',
  })) as { text: string };

  assert.match(value.text, /只修 bug/);
  assert.match(value.text, /不要顺手重构/);
  assert.equal(tool.requiresApproval, undefined, '提问本身不需要审批');

  const unavailable = createAskUserTool(undefined);
  await assert.rejects(
    () => unavailable.run({ question: '在吗' }, {
      signal: new AbortController().signal, sessionId: 's', cwd: process.cwd(), callId: 'c',
    }),
    /没有用户提问通道/,
  );
});

test('端到端：默认系统 agent 通过对话调用 task_plan / task_run', async () => {
  const dir = mkdtempSync(join(root, 'agent-'));
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));
  const runStore = new RunStore(join(dir, '.harness', 'runs'));
  const session = Session.create(store, { cwd: workspace.path, model: 'mock' });
  session.append('system/message', {
    content: '你是 mini-harness 里的编码 agent\n\n## 工作模式：长程任务（默认系统 agent 编排）\n先对话，再 task_plan。',
  });
  session.flush(true);

  let outer = 0;
  const adapter = new MockAdapter((req: LlmRequest): StreamChunk[] => {
    const system = req.messages.find((message) => message.role === 'system')?.content ?? '';
    if (system.includes('工作模式：长程任务')) {
      outer++;
      if (outer === 1) {
        return [
          { kind: 'tool-call', index: 0, id: 'call_plan', name: 'task_plan', argumentsDelta: JSON.stringify({ brief: '补默认 deny' }) },
          { kind: 'usage', input: 20, output: 5 },
          { kind: 'finish', reason: 'tool-calls' },
        ];
      }
      if (outer === 2) {
        return [
          { kind: 'tool-call', index: 0, id: 'call_run', name: 'task_run', argumentsDelta: '{}' },
          { kind: 'usage', input: 30, output: 6 },
          { kind: 'finish', reason: 'tool-calls' },
        ];
      }
      return textChunks('完成：两个节点都通过了。');
    }
    if (system.includes('任务编排器')) return textChunks(graphJson);
    return textChunks('节点完成', { input: 15, output: 4 });
  });

  const registry = new ToolRegistry();
  for (const tool of createOrchestrationTools({
    session,
    workspace: workspace.path,
    store,
    profiles: () => [mockAgent],
    llm: adapter,
    model: 'mock',
    env,
    createAdapter: () => adapter,
    makeTools: () => [],
    acceptanceRunner: passRunner,
    runStore,
  })) {
    registry.register(tool);
  }

  const agent = new Agent({ session, registry, llm: adapter, model: 'mock', maxSteps: 8 });
  await agent.send('把默认 deny 补上，然后跑测试');
  await agent.waitIdle();

  const calls = session.events.filter((event) => event.type === 'tool/call').map((event) => event.data.name);
  assert.deepEqual(calls, ['task_plan', 'task_run']);
  assert.ok(session.events.some((event) => event.type === 'mode/graph'));
  assert.ok(session.events.some((event) => event.type === 'mode/run'));
  assert.ok(session.events.some((event) => event.type === 'mode/progress'));
  assert.ok(loadTask(workspace.path, session.id));
  assert.equal(runStore.list().length, 1);
  const final = session.deriveMessages().at(-1);
  assert.equal(final?.role, 'assistant');
  assert.match(final?.content ?? '', /完成/);
  assert.equal(agent.lastTurn?.reason.kind, 'complete');
});

