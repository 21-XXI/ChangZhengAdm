import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import type { AcceptanceRunner } from '../src/plugins/workflow/orchestrator/acceptance.ts';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { executeGraph } from '../src/plugins/workflow/orchestrator/execute.ts';
import { planGraph } from '../src/plugins/workflow/orchestrator/plan.ts';
import type { TaskGraph } from '../src/plugins/workflow/orchestrator/types.ts';

const root = join(process.cwd(), '.harness', 'test-orch');
mkdirSync(root, { recursive: true });

const profiles: HarnessProfile[] = [
  {
    id: 'implement',
    name: '实现者',
    role: 'implement',
    model: { provider: 'mock', model: 'mock' },
    tools: { include: ['read'] },
    scope: { read: ['**'], write: ['src/**'] },
  },
  {
    id: 'verify',
    name: '验证者',
    role: 'verify',
    model: { provider: 'mock', model: 'mock' },
    tools: { include: ['read'] },
    scope: { read: ['**'], write: [] },
    sandbox: 'read-only',
  },
];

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

function planAdapter(text: string): MockAdapter {
  return new MockAdapter(() => [
    { kind: 'text', delta: text },
    { kind: 'finish', reason: 'stop' },
  ]);
}

function graphOf(nodes: unknown[]): TaskGraph {
  return { id: 'g1', brief: '把 scope 的默认 deny 补上', nodes: nodes as TaskGraph['nodes'] };
}

const runnerPass: AcceptanceRunner = { async run() { return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }; } };
const runnerFail: AcceptanceRunner = { async run() { return { exitCode: 1, stdout: 'FAIL auth', stderr: '', timedOut: false }; } };

/* --------------------------------- 计划器 --------------------------------- */

test('计划器：解析 JSON、校验 profile、保留原始输出', async () => {
  const text = JSON.stringify({
    nodes: [
      { id: 'n1', title: '改 scope', profile: 'implement', instruction: '在 checkScope 里加 dist deny', dependsOn: [] },
      {
        id: 'n2',
        title: '跑测试',
        profile: 'verify',
        instruction: '跑 pnpm test',
        dependsOn: ['n1'],
        acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
      },
    ],
  });

  const result = await planGraph({
    brief: '补默认 deny',
    llm: planAdapter('```json\n' + text + '\n```'),
    model: 'mock',
    profiles,
    env,
    signal: new AbortController().signal,
    singleNodeChars: 0,
  });

  assert.equal(result.graph.nodes.length, 2);
  assert.deepEqual(result.graph.nodes[1].dependsOn, ['n1']);
  assert.equal(result.graph.nodes[1].acceptance?.[0].kind, 'cmd');
  assert.equal(result.graph.brief, '补默认 deny');
  assert.ok(result.raw.includes('"nodes"'));
});

test('计划器：旧 profile 自动迁移 role；非法产出回退单节点', async () => {
  const base = { brief: 'x', model: 'mock', profiles, env, signal: new AbortController().signal, singleNodeChars: 0 };

  const unknown = await planGraph({
    ...base,
    llm: planAdapter(
      JSON.stringify({ nodes: [{ id: 'n1', title: 't', profile: 'ghost', instruction: 'x', dependsOn: [] }] }),
    ),
  });
  assert.equal(unknown.graph.nodes[0].role.name, 'ghost');

  const forward = await planGraph({
    ...base,
    llm: planAdapter(
      JSON.stringify({ nodes: [{ id: 'n1', title: 't', profile: 'implement', instruction: 'x', dependsOn: ['n9'] }] }),
    ),
  });
  assert.equal(forward.graph.nodes.length, 1);
  assert.match(forward.raw, /回退单节点/);

  const noJson = await planGraph({ ...base, llm: planAdapter('我觉得应该先重构') });
  assert.equal(noJson.graph.nodes.length, 1);
  assert.match(noJson.raw, /回退单节点/);
});

/* --------------------------------- 计划器闸门 --------------------------------- */

test('闸门：短任务直接给单节点图，且不调用计划器', async () => {
  let called = 0;
  const llm = new MockAdapter(() => {
    called++;
    return [{ kind: 'text', delta: '{"nodes":[]}' }, { kind: 'finish', reason: 'stop' }];
  });

  const result = await planGraph({
    brief: '解释一下 session.ts 里缓存的失效时机',
    llm,
    model: 'mock',
    profiles,
    env,
    signal: new AbortController().signal,
  });

  assert.equal(called, 0, '短任务不该花一次计划器调用');
  assert.equal(result.graph.nodes.length, 1);
  assert.equal(result.graph.nodes[0].instruction, '解释一下 session.ts 里缓存的失效时机');
  assert.match(result.raw, /闸门/);
});

test('闸门：有操作符或较长的任务仍然交给计划器', async () => {
  const longBrief =
    '给 scope.ts 补上 dist 与 build 的默认拒绝，然后补一个测试覆盖它，最后跑一遍全量测试确认没有回归。';
  let called = 0;
  const llm = new MockAdapter(() => {
    called++;
    return [
      { kind: 'text', delta: JSON.stringify({ nodes: [{ id: 'n1', title: 't', profile: 'implement', instruction: 'x', dependsOn: [] }] }) },
      { kind: 'finish', reason: 'stop' },
    ];
  });

  const result = await planGraph({
    brief: longBrief,
    llm,
    model: 'mock',
    profiles,
    env,
    signal: new AbortController().signal,
  });

  assert.equal(called, 1, '复杂任务应走计划器');
  assert.equal(result.graph.nodes.length, 1);
});

/* --------------------------------- 执行器 --------------------------------- */

function deps(overrides: Record<string, unknown> = {}) {
  const store = new SessionStore(mkdtempSync(join(root, 'run-')));
  return {
    store,
    options: {
      workspace: process.cwd(),
      store,
      profiles,
      createAdapter: () =>
        new MockAdapter(() => [
          { kind: 'text', delta: 'done' },
          { kind: 'usage', input: 100, output: 10 },
          { kind: 'finish', reason: 'stop' },
        ]),
      makeTools: () => [],
      acceptanceRunner: runnerPass,
      ...overrides,
    },
  };
}

test('执行器：按依赖顺序跑，账本记录 usage 与步数', async () => {
  const { store, options } = deps();
  const graph = graphOf([
    { id: 'n1', title: '实现', profile: 'implement', instruction: '改代码', dependsOn: [] },
    {
      id: 'n2',
      title: '验收',
      profile: 'verify',
      instruction: '跑测试',
      dependsOn: ['n1'],
      acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
    },
  ]);

  const run = await executeGraph(graph, options as any);
  assert.equal(run.status, 'completed');
  assert.deepEqual(run.nodes.map((node) => node.status), ['unverified', 'passed']);
  assert.ok(run.nodes[1].sessionId, '每个节点应有独立会话');
  assert.equal(run.ledger.inputTokens, 200, '两个节点各 1 步、每步 100 input');
  assert.equal(run.ledger.outputTokens, 20);
  assert.equal(run.ledger.retries, 0);

  // 节点会话真的落盘了
  const reopened = Session.open(store, run.nodes[0].sessionId!);
  assert.ok(reopened.deriveMessages().length >= 2);
});

test('执行器：验收失败 → 只把失败项回灌同一会话重试，然后通过', async () => {
  let calls = 0;
  const flaky: AcceptanceRunner = {
    async run() {
      calls++;
      return calls === 1
        ? { exitCode: 1, stdout: 'FAIL: auth test failed', stderr: '', timedOut: false }
        : { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
  };
  const { store, options } = deps({ acceptanceRunner: flaky });
  const graph = graphOf([
    {
      id: 'n1',
      title: '实现并验收',
      profile: 'implement',
      instruction: '实现登录',
      dependsOn: [],
      acceptance: [{ kind: 'cmd', cmd: 'pnpm test', expect: { exitCode: 0 } }],
    },
  ]);

  const run = await executeGraph(graph, { ...(options as any), maxRetries: 1 });
  assert.equal(run.status, 'completed');
  assert.equal(run.nodes[0].status, 'passed');
  assert.equal(run.ledger.retries, 1);
  assert.equal(calls, 2, '验收应该跑了两次');

  // 关键：重试是"发给同一个 agent 会话"，且只带失败项
  const session = Session.open(store, run.nodes[0].sessionId!);
  const userMessages = session.events.filter((event) => event.type === 'user/message').map((event) => event.data.content);
  assert.equal(userMessages.length, 2);
  assert.match(userMessages[1], /验收没有通过/);
  assert.match(userMessages[1], /FAIL: auth test failed/);
});

test('执行器：重试用尽仍失败 → 节点 failed，不阻塞无关节点', async () => {
  const { options } = deps({ acceptanceRunner: runnerFail });
  const graph = graphOf([
    {
      id: 'n1',
      title: '必然失败',
      profile: 'implement',
      instruction: 'x',
      dependsOn: [],
      acceptance: [{ kind: 'cmd', cmd: 'false', expect: { exitCode: 0 } }],
    },
    { id: 'n2', title: '独立任务', profile: 'implement', instruction: 'y', dependsOn: [] },
  ]);

  const run = await executeGraph(graph, { ...(options as any), maxRetries: 0 });
  assert.equal(run.status, 'failed');
  assert.equal(run.nodes[0].status, 'failed');
  assert.equal(run.nodes[1].status, 'unverified', '无依赖的节点照常执行');
});

test('执行器：上游失败时下游 blocked，且不创建会话（不浪费 token）', async () => {
  const { options } = deps({ acceptanceRunner: runnerFail });
  const graph = graphOf([
    {
      id: 'n1',
      title: '失败',
      profile: 'implement',
      instruction: 'x',
      dependsOn: [],
      acceptance: [{ kind: 'cmd', cmd: 'false', expect: { exitCode: 0 } }],
    },
    { id: 'n2', title: '下游', profile: 'verify', instruction: 'y', dependsOn: ['n1'] },
  ]);

  const run = await executeGraph(graph, { ...(options as any), maxRetries: 0 });
  const downstream = run.nodes.find((node) => node.nodeId === 'n2')!;
  assert.equal(downstream.status, 'blocked');
  assert.equal(downstream.sessionId, undefined);
  assert.match(downstream.error ?? '', /上游 n1 未通过/);
});

test('执行器：模型报错的节点必须显式失败，不能显示成"未设验收"', async () => {
  const { store } = deps();
  const failing = new MockAdapter(() => [
    { kind: 'finish', reason: 'error', error: { code: 'AUTH', message: '缺少 key' } },
  ]);
  const graph = graphOf([{ id: 'n1', title: '会失败', profile: 'implement', instruction: 'x', dependsOn: [] }]);

  const run = await executeGraph(graph, {
    workspace: process.cwd(),
    store,
    profiles,
    createAdapter: () => failing,
    makeTools: () => [],
  } as any);

  assert.equal(run.nodes[0].status, 'failed');
  assert.match(run.nodes[0].error ?? '', /轮次失败/);
  assert.match(run.nodes[0].error ?? '', /缺少 key/);
  assert.equal(run.status, 'failed');
});

test('产物上下文：下游默认拿到上游"确认的事实"，而不是只知道上游跑完了', async () => {
  const { store } = deps();
  const requests: Array<Array<{ role: string; content: string }>> = [];
  const artifactText = '确认：checkScope 在 src/kernel/scope.ts:31，deny 优先于 allow。';

  const graph = graphOf([
    { id: 'n1', title: '调查', profile: 'implement', instruction: '找出 checkScope 在哪', dependsOn: [] },
    { id: 'n2', title: '改代码', profile: 'implement', instruction: '根据调查结果改代码', dependsOn: ['n1'] },
  ]);

  const run = await executeGraph(graph, {
    workspace: process.cwd(),
    store,
    profiles,
    createAdapter: () =>
      new MockAdapter((req) => {
        requests.push(req.messages.map((message) => ({ role: message.role, content: message.content })));
        return [
          { kind: 'text', delta: artifactText },
          { kind: 'finish', reason: 'stop' },
        ];
      }),
    makeTools: () => [],
  } as any);

  // 上游产物被记录下来
  assert.equal(run.nodes[0].artifact, artifactText);

  // 下游的指令里带上了产物，并且明确要求"不要重新探索"
  const downstream = requests[1];
  const userText = downstream.filter((message) => message.role === 'user').map((message) => message.content).join('\n');
  assert.match(userText, /上游产物/);
  assert.match(userText, /不要为了同一件事重新探索/);
  assert.ok(userText.includes(artifactText), '产物正文必须在指令里');
});

test('产物上下文：显式指定空来源时不注入任何产物', async () => {
  const { store } = deps();
  const requests: string[] = [];

  const graph = graphOf([
    { id: 'n1', title: '调查', profile: 'implement', instruction: 'x', dependsOn: [] },
    {
      id: 'n2',
      title: '独立执行',
      profile: 'implement',
      instruction: 'y',
      dependsOn: ['n1'],
      context: [{ kind: 'artifact', from: [] }],
    },
  ]);

  await executeGraph(graph, {
    workspace: process.cwd(),
    store,
    profiles,
    createAdapter: () =>
      new MockAdapter((req) => {
        requests.push(req.messages.filter((message) => message.role === 'user').map((message) => message.content).join('\n'));
        return [
          { kind: 'text', delta: '产物内容' },
          { kind: 'finish', reason: 'stop' },
        ];
      }),
    makeTools: () => [],
  } as any);

  assert.ok(!requests[1].includes('上游产物'), '显式空来源不应注入产物');
  assert.match(requests[1], /上游已完成/, '仍应告知依赖状态');
});

test('产物上下文：超长产物按 maxChars 截断', async () => {
  const { store } = deps();
  const requests: string[] = [];
  const long = '很长的结论'.repeat(200);

  const graph = graphOf([
    { id: 'n1', title: '调查', profile: 'implement', instruction: 'x', dependsOn: [] },
    {
      id: 'n2',
      title: '下游',
      profile: 'implement',
      instruction: 'y',
      dependsOn: ['n1'],
      context: [{ kind: 'artifact', from: ['n1'], maxChars: 100 }],
    },
  ]);

  await executeGraph(graph, {
    workspace: process.cwd(),
    store,
    profiles,
    createAdapter: () =>
      new MockAdapter((req) => {
        requests.push(req.messages.filter((message) => message.role === 'user').map((message) => message.content).join('\n'));
        return [
          { kind: 'text', delta: long },
          { kind: 'finish', reason: 'stop' },
        ];
      }),
    makeTools: () => [],
  } as any);

  assert.ok(requests[1].includes('很长的结论'), '应有产物');
  assert.ok(!requests[1].includes(long), '必须按 maxChars 截断');
});

test('验收：节点自己写了验收时以节点为准', async () => {
  const withAcceptance: HarnessProfile[] = profiles.map((profile) =>
    profile.id === 'implement'
      ? { ...profile, acceptance: [{ kind: 'cmd', cmd: 'profile-level', expect: { exitCode: 0 } }] }
      : profile,
  );
  const store = new SessionStore(mkdtempSync(join(root, 'run-')));
  const seen: string[] = [];
  const runner: AcceptanceRunner = {
    async run(argv) {
      seen.push(argv.join(' '));
      return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
    },
  };

  await executeGraph(
    graphOf([
      {
        id: 'n1',
        title: '实现',
        profile: 'implement',
        instruction: 'x',
        dependsOn: [],
        acceptance: [{ kind: 'cmd', cmd: 'node-level', expect: { exitCode: 0 } }],
      },
    ]),
    {
      workspace: process.cwd(),
      store,
      profiles: withAcceptance,
      createAdapter: () =>
        new MockAdapter(() => [
          { kind: 'text', delta: 'done' },
          { kind: 'finish', reason: 'stop' },
        ]),
      makeTools: () => [],
      acceptanceRunner: runner,
    } as any,
  );

  assert.ok(seen.some((line) => line.includes('node-level')), '应执行节点级验收');
  assert.ok(!seen.some((line) => line.includes('profile-level')), '不应执行 profile 级验收');
});

test('执行器：任务图有环时直接拒绝', async () => {
  const { options } = deps();
  const graph = graphOf([
    { id: 'n1', title: 'a', profile: 'implement', instruction: 'x', dependsOn: ['n2'] },
    { id: 'n2', title: 'b', profile: 'implement', instruction: 'y', dependsOn: ['n1'] },
  ]);
  await assert.rejects(() => executeGraph(graph, options as any), /存在环/);
});

