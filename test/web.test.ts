import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Agent } from '../src/kernel/agent.ts';
import type { LlmRequest, StreamChunk } from '../src/kernel/events.ts';
import { Session } from '../src/kernel/session.ts';
import { Metrics } from '../src/kernel/metrics.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { defineTool, ToolRegistry } from '../src/kernel/tools/registry.ts';
import { AgentStore } from '../src/plugins/core/agents/store.ts';
import { TOOL_IDS } from '../src/plugins/core/presets/profile.ts';
import { RunStore } from '../src/plugins/workflow/orchestrator/store.ts';
import { createAskUserTool } from '../src/plugins/core/ask/ask.ts';
import type { WebServer } from '../src/plugins/web/server.ts';
import { WebServer as Server } from '../src/plugins/web/server.ts';

const root = join(process.cwd(), '.harness', 'test-web');
mkdirSync(root, { recursive: true });

/** 原生 http 请求：fetch 不允许覆盖 Host / Origin，守卫测试只能用底层 */
function rawRequest(
  port: number,
  options: { method?: string; path?: string; host?: string; origin?: string; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body ?? '';
    const headers: Record<string, string> = {};
    if (options.host) headers.host = options.host;
    if (options.origin) headers.origin = options.origin;
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(payload));
    }
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

interface SseEvent {
  event: string;
  data: any;
}

function startServer(
  script: StreamChunk[],
  options: {
    requiresApproval?: boolean;
    runGraph?: any;
    planBrief?: any;
    responder?: (req: LlmRequest) => StreamChunk[];
    pluginRoot?: string;
    pluginsConfigPath?: string;
    pluginRoutes?: () => import('../src/kernel/plugin/types.ts').PluginWebRoute[];
    maxBodyBytes?: number;
    approvalsPath?: string;
    agents?: AgentStore;
    metrics?: Metrics;
    authToken?: string;
    commands?: () => Array<{ id: string; description?: string }>;
    runCommand?: (id: string, args: string[]) => Promise<void>;
    updatePluginConfig?: (id: string, config: Record<string, unknown>) => Promise<void>;
    testProvider?: (provider: string, model: string) => Promise<string>;
    externalBackends?: () => Array<{ id: string; command: string; title: string; available: boolean; output?: string; network?: string }>;
  } = {},
) {
  const store = new SessionStore(mkdtempSync(join(root, 'srv-')));

  const registry = new ToolRegistry();
  registry.register(
    defineTool<{ text: string }>({
      name: 'echo',
      description: '回显',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      isConcurrencySafe: () => true,
      run: async (args) => ({ text: args.text ?? '' }),
      render: (_args, value) => (value as { text: string }).text,
    }),
  );
  registry.register(
    defineTool<{ command: string }>({
      name: 'danger',
      description: '危险操作',
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      requiresApproval: options.requiresApproval ?? true,
      run: async (args) => ({ ran: args.command }),
      render: (_args, value) => `ran ${(value as { ran: string }).ran}`,
    }),
  );

  const server = new Server({
    cwd: process.cwd(),
    store,
    model: 'mock',
    approvalTimeoutMs: 2_000,
    runGraph: options.runGraph,
    planBrief: options.planBrief,
    pluginRoot: options.pluginRoot,
    pluginsConfigPath: options.pluginsConfigPath,
    pluginRoutes: options.pluginRoutes,
    maxBodyBytes: options.maxBodyBytes,
    approvalsPath: options.approvalsPath,
    metrics: options.metrics,
    authToken: options.authToken,
    commands: options.commands,
    runCommand: options.runCommand,
    updatePluginConfig: options.updatePluginConfig,
    testProvider: options.testProvider,
    externalBackends: options.externalBackends as never,
    agents: options.agents,
    runtimeFactory: (session, ui) =>
      new Agent({
        session,
        registry,
        llm: new MockAdapter(options.responder ?? (() => script)),
        model: 'mock',
        hooks: ui.hooks,
        onText: ui.onText,
        onToolStart: ui.onToolStart,
        onToolResult: ui.onToolResult,
        onCompact: ui.onCompact,
      }),
  });

  return { server, store };
}

async function openStream(url: string, sessionId: string) {
  return openAnyStream(`${url}/api/sessions/${sessionId}/stream`);
}

async function openAnyStream(fullUrl: string) {
  const response = await fetch(fullUrl);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  async function readOnce(): Promise<boolean> {
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), 100),
      ),
    ]);
    if (result.done) return false;
    buffer += decoder.decode(result.value as Uint8Array, { stream: true });
    return true;
  }

  async function next(predicate: (event: SseEvent) => boolean, timeoutMs = 5_000): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const index = buffer.indexOf('\n\n');
      if (index !== -1) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const eventName = frame.split('\n').find((line) => line.startsWith('event: '))?.slice(7);
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '))?.slice(6);
        if (eventName) {
          const event = { event: eventName, data: dataLine ? JSON.parse(dataLine) : null };
          if (predicate(event)) return event;
        }
        continue;
      }
      await readOnce();
    }
    throw new Error('等待 SSE 事件超时');
  }

  return { next, close: () => reader.cancel() };
}

test('Web UI 骨架：首页、建会话、列表、SSE 历史', async () => {
  const { server } = startServer([{ kind: 'text', delta: '你好' }, { kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const page = await fetch(url);
    const html = await page.text();
    assert.match(html, /mini-harness/);
    assert.match(html, /\/assets\/app\.js/);
    const appJs = await (await fetch(`${url}/assets/app.js`)).text();
    assert.match(appJs, /EventSource/);

    const created = await fetch(`${url}/api/sessions`, { method: 'POST' });
    assert.equal(created.status, 201);
    const { id } = (await created.json()) as { id: string };

    const list = (await (await fetch(`${url}/api/sessions`)).json()) as { sessions: Array<{ id: string }> };
    assert.ok(list.sessions.some((session) => session.id === id));

    const stream = await openStream(url, id);
    const history = await stream.next((event) => event.event === 'history');
    assert.equal(history.data.sessionId, id);
    assert.ok(Array.isArray(history.data.messages));
    stream.close();
  } finally {
    await server.close();
  }
});

test('长程任务 API：每模式 agent、会话模型、任务文件读写', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const agents = (await (await fetch(`${url}/api/agents`)).json()) as {
      agents: Record<string, { tools: { include: string[] } }>;
    };
    for (const id of ['standard', 'ptc', 'long-horizon']) {
      assert.ok(agents.agents[id], `每个模式都要有 agent 配置 ${id}`);
    }

    const modes = (await (await fetch(`${url}/api/modes`)).json()) as {
      models: string[];
      defaultModel: string;
    };
    assert.ok(modes.models.length > 0);

    const created = await fetch(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'long-horizon', model: 'custom-model' }),
    });
    assert.equal(created.status, 201);
    const session = (await created.json()) as { id: string; mode: string; model: string };
    assert.equal(session.mode, 'long-horizon');
    assert.equal(session.model, 'custom-model', '模型选择要写进会话 header');

    const empty = (await (await fetch(`${url}/api/sessions/${session.id}/task`)).json()) as { task: unknown };
    assert.equal(empty.task, null);

    const graph = {
      id: 'task_g',
      brief: '演示',
      nodes: [
        {
          id: 'n1', title: '实现', profile: 'implement', instruction: 'x', dependsOn: [],
          role: { name: '本节点只读', tools: ['read'], scope: { read: ['src/**'], write: [] } },
        },
      ],
    };
    const saved = await fetch(`${url}/api/sessions/${session.id}/task`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ graph }),
    });
    assert.equal(saved.status, 200);
    const task = (await (await fetch(`${url}/api/sessions/${session.id}/task`)).json()) as {
      task: { path: string; graph: { nodes: Array<{ role?: { name: string; tools: string[] } }> } };
    };
    assert.ok(task.task.path.startsWith('.harness/tasks/'));
    assert.equal(task.task.graph.nodes[0].role?.name, '本节点只读');
    assert.deepEqual(task.task.graph.nodes[0].role?.tools, ['read']);

    const list = (await (await fetch(`${url}/api/sessions`)).json()) as { sessions: Array<{ id: string; model?: string }> };
    assert.equal(list.sessions.find((item) => item.id === session.id)?.model, 'custom-model');
  } finally {
    await server.close();
  }
});

test('询问框：ask_user 挂起 → POST 回答 → 工具结果回灌', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'ask-')));
  const server = new Server({
    cwd: process.cwd(),
    store,
    model: 'mock',
    runtimeFactory: (session, ui) => {
      const registry = new ToolRegistry();
      registry.register(createAskUserTool(async (request) => ui.askUser!(request)));
      return new Agent({
        session,
        registry,
        llm: new MockAdapter((req) => {
          const last = req.messages[req.messages.length - 1];
          if (last?.role === 'tool') return [{ kind: 'text', delta: '收到' }, { kind: 'finish', reason: 'stop' }];
          return [
            {
              kind: 'tool-call',
              index: 0,
              id: 'ask_1',
              name: 'ask_user',
              argumentsDelta: JSON.stringify({ question: '这次做到哪一步？', options: [{ label: '只修 bug' }] }),
            },
            { kind: 'finish', reason: 'tool-calls' },
          ];
        }),
        model: 'mock',
        hooks: ui.hooks,
        onText: ui.onText,
        onToolStart: ui.onToolStart,
        onToolResult: ui.onToolResult,
      });
    },
  });
  const { url } = await server.listen();
  try {
    const created = await fetch(`${url}/api/sessions`, { method: 'POST' });
    const { id } = (await created.json()) as { id: string };
    const stream = await openStream(url, id);
    await stream.next((event) => event.event === 'history');

    await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '开始吧' }),
    });

    const question = await stream.next((event) => event.event === 'question');
    assert.match(question.data.question, /做到哪一步/);
    assert.equal(question.data.options[0].label, '只修 bug');

    const answered = await fetch(`${url}/api/sessions/${id}/question/${question.data.questionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selected: ['只修 bug'] }),
    });
    assert.equal(answered.status, 200);

    const result = await stream.next((event) => event.event === 'tool-result');
    assert.match(result.data.result.content, /只修 bug/);
    stream.close();
  } finally {
    await server.close();
  }
});

test('会话设置：权限模式与推理强度可切换，并在历史里重放', async () => {
  const { server } = startServer([{ kind: 'text', delta: '好' }, { kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const created = await fetch(`${url}/api/sessions`, { method: 'POST' });
    const { id } = (await created.json()) as { id: string };
    const stream = await openStream(url, id);
    const history = await stream.next((event) => event.event === 'history');
    assert.equal(history.data.settings.permission, 'workspace-write');

    const saved = await fetch(`${url}/api/sessions/${id}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ permission: 'read-only', reasoningEffort: 'high' }),
    });
    assert.equal(saved.status, 200);
    const body = (await saved.json()) as { settings: { permission: string; reasoningEffort: string } };
    assert.equal(body.settings.permission, 'read-only');
    assert.equal(body.settings.reasoningEffort, 'high');

    const pushed = await stream.next((event) => event.event === 'settings');
    assert.equal(pushed.data.permission, 'read-only');
    assert.equal(pushed.data.reasoningEffort, 'high');
    stream.close();

    // 新连接应从事件日志重放设置
    const stream2 = await openStream(url, id);
    const history2 = await stream2.next((event) => event.event === 'history');
    assert.equal(history2.data.settings.permission, 'read-only');
    assert.equal(history2.data.settings.reasoningEffort, 'high');
    stream2.close();

    const bad = await fetch(`${url}/api/sessions/${id}/settings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ permission: 'root' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test('Agent 配置：按模式读取/保存 .harness/agents.json', async () => {
  const dir = mkdtempSync(join(root, 'agents-api-'));
  const store = new AgentStore(dir, 'deepseek-chat');
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { agents: store });
  const { url } = await server.listen();
  try {
    const listed = (await (await fetch(`${url}/api/agents`)).json()) as {
      agents: Record<string, { sandbox: string }>;
      path: string;
    };
    assert.equal(listed.agents.standard.sandbox, 'workspace-write');
    assert.ok(listed.path.endsWith('agents.json'));

    const saved = await fetch(`${url}/api/agents`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'standard', patch: { sandbox: 'read-only', context: { window: 32000 } } }),
    });
    assert.equal(saved.status, 200);
    assert.ok(existsSync(join(dir, '.harness', 'agents.json')));

    const after = (await (await fetch(`${url}/api/agents`)).json()) as {
      agents: Record<string, { sandbox: string; context: { window: number } }>;
    };
    assert.equal(after.agents.standard.sandbox, 'read-only');
    assert.equal(after.agents.standard.context.window, 32000);
  } finally {
    await server.close();
  }
});

test('插件管理：列表读内置清单，开关只写工作区覆盖', async () => {
  const dir = mkdtempSync(join(root, 'plugins-api-'));
  const configPath = join(dir, '.harness', 'plugins.json');
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { pluginsConfigPath: configPath });
  const { url } = await server.listen();
  try {
    const listed = (await (await fetch(`${url}/api/plugins`)).json()) as {
      plugins: Array<{ id: string; enabled: boolean; builtin: boolean }>;
    };
    assert.ok(listed.plugins.length >= 6);
    const ptc = listed.plugins.find((plugin) => plugin.id === 'mode-ptc')!;
    assert.equal(ptc.enabled, true);
    assert.equal(ptc.builtin, true);

    const saved = await fetch(`${url}/api/plugins/mode-ptc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(saved.status, 200);
    const written = JSON.parse(readFileSync(configPath, 'utf8')) as { plugins: Array<{ id: string; enabled: boolean }> };
    assert.equal(written.plugins.find((plugin) => plugin.id === 'mode-ptc')?.enabled, false);

    const after = (await (await fetch(`${url}/api/plugins`)).json()) as {
      plugins: Array<{ id: string; enabled: boolean; overridden: boolean }>;
    };
    const off = after.plugins.find((plugin) => plugin.id === 'mode-ptc')!;
    assert.equal(off.enabled, false);
    assert.equal(off.overridden, true);

    const locked = await fetch(`${url}/api/plugins/core`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(locked.status, 400);
    assert.match(String(((await locked.json()) as { error: string }).error), /基础插件不能禁用/);
  } finally {
    await server.close();
  }
});

test('插件卸载：删工作区目录与清单条目，内置插件拒绝', async () => {
  const dir = mkdtempSync(join(root, 'plugins-uninstall-'));
  const configPath = join(dir, '.harness', 'plugins.json');
  const id = `uninstall-test-${Date.now().toString(36)}`;
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify({ version: 1, plugins: [{ id, entry: `plugins/${id}/index.ts`, enabled: true }] }),
    'utf8',
  );
  const pluginDir = join(process.cwd(), '.harness', 'plugins', id);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(join(pluginDir, 'index.ts'), `export default { id: '${id}', setup() {} };`, 'utf8');

  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { pluginsConfigPath: configPath });
  const { url } = await server.listen();
  try {
    const builtin = await fetch(`${url}/api/plugins/core/uninstall`, { method: 'POST' });
    assert.equal(builtin.status, 400, '内置插件不能卸载');

    const response = await fetch(`${url}/api/plugins/${id}/uninstall`, { method: 'POST' });
    assert.equal(response.status, 200);
    const payload = (await response.json()) as { ok: boolean; removedDir: boolean };
    assert.equal(payload.ok, true);
    assert.equal(payload.removedDir, true);
    assert.equal(existsSync(pluginDir), false, '插件目录应被删除');
    const written = JSON.parse(readFileSync(configPath, 'utf8')) as { plugins: Array<{ id: string }> };
    assert.equal(written.plugins.length, 0, '清单条目应被移除');
  } finally {
    await server.close();
  }
});

test('发消息 → SSE 推流式文本与状态', async () => {
  const { server } = startServer([
    { kind: 'text', delta: '你' },
    { kind: 'text', delta: '好呀' },
    { kind: 'usage', input: 10, output: 2 },
    { kind: 'finish', reason: 'stop' },
  ]);
  const { url } = await server.listen();
  try {
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const stream = await openStream(url, id);
    await stream.next((event) => event.event === 'history');

    const posted = await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '你好' }),
    });
    assert.equal(posted.status, 202);

    // 把所有 text 增量收集起来，必须一字不差（防止首包丢失）
    let streamed = '';
    const collected: string[] = [];
    const done = await (async () => {
      for (;;) {
        const event = await stream.next(() => true);
        if (event.event === 'text') {
          streamed += event.data.delta;
          collected.push(event.data.delta);
        }
        if (event.event === 'status' && event.data.running === false) return event;
      }
    })();
    assert.equal(done.data.reason.kind, 'complete');
    assert.deepEqual(collected, ['你', '好呀']);
    assert.equal(streamed, '你好呀');

    const messages = await (await fetch(`${url}/api/sessions/${id}/stream`)).body;
    assert.ok(messages);
    stream.close();
  } finally {
    await server.close();
  }
});

test('审批：SSE 弹请求 → 浏览器允许 → 工具执行', async () => {
  const { server } = startServer(
    [
      {
        kind: 'tool-call',
        index: 0,
        id: 'call_1',
        name: 'danger',
        argumentsDelta: JSON.stringify({ command: 'rm -rf build' }),
      },
      { kind: 'finish', reason: 'tool-calls' },
    ],
    { requiresApproval: true },
  );
  const { url } = await server.listen();
  try {
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const stream = await openStream(url, id);
    await stream.next((event) => event.event === 'history');

    await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '删掉 build' }),
    });

    const approval = await stream.next((event) => event.event === 'approval');
    assert.equal(approval.data.tool, 'danger');
    assert.match(approval.data.displayReason, /rm -rf build/);

    const decided = await fetch(`${url}/api/sessions/${id}/approval/${approval.data.callId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    assert.equal(decided.status, 200);

    const result = await stream.next((event) => event.event === 'tool-result');
    assert.equal(result.data.result.isError, false);
    assert.match(result.data.result.content, /ran rm -rf build/);
    stream.close();
  } finally {
    await server.close();
  }
});

test('审批：拒绝后工具失败且不再执行', async () => {
  const { server } = startServer(
    [
      {
        kind: 'tool-call',
        index: 0,
        id: 'call_2',
        name: 'danger',
        argumentsDelta: JSON.stringify({ command: 'shutdown' }),
      },
      { kind: 'finish', reason: 'tool-calls' },
    ],
    { requiresApproval: true },
  );
  const { url } = await server.listen();
  try {
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const stream = await openStream(url, id);
    await stream.next((event) => event.event === 'history');

    await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '关机' }),
    });

    const approval = await stream.next((event) => event.event === 'approval');
    await fetch(`${url}/api/sessions/${id}/approval/${approval.data.callId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'deny' }),
    });

    const result = await stream.next((event) => event.event === 'tool-result');
    assert.equal(result.data.result.isError, true);
    assert.match(result.data.result.content, /TOOL_DENIED/);
    stream.close();
  } finally {
    await server.close();
  }
});

test('未知会话返回 404', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    assert.equal((await fetch(`${url}/api/sessions/nope/stream`)).status, 404);
    const missing = await fetch(`${url}/api/sessions/nope/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

/* ------------------------------ 渲染器与运行视图 ------------------------------ */

test('渲染器插件、样式与单页壳可访问', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const js = await fetch(`${url}/assets/renderers.js`);
    assert.equal(js.status, 200);
    const source = await js.text();
    assert.match(source, /MHRenderers/);
    assert.match(source, /register\(/);
    assert.match(source, /markdown/);

    // 单页壳：四个视图共用，顶部导航与视图标签在 app.js 里
    for (const path of ['/', '/runs', '/editor', '/graph', '/settings', '/memory', '/cards', '/terminal']) {
      const page = await fetch(`${url}${path}`);
      assert.equal(page.status, 200, `${path} 应返回单页壳`);
      const html = await page.text();
      assert.match(html, /\/assets\/app\.js/);
      assert.match(html, /\/assets\/ui\.css/);
    }

    const appJs = await (await fetch(`${url}/assets/app.js`)).text();
    assert.match(appJs, /运行视图/);
    assert.match(appJs, /任务图/);
    assert.match(appJs, /Agent 配置/);
    assert.match(appJs, /EventSource/);

    const background = await fetch(`${url}/assets/background.png`);
    assert.equal(background.status, 200, '欢迎页背景图应可访问');
    assert.match(background.headers.get('content-type') ?? '', /image\//);

    const card = await fetch(`${url}/assets/cards/1_Text.png`);
    assert.equal(card.status, 200, '卡面素材应可访问');
    assert.match(card.headers.get('content-type') ?? '', /image\//);

    const css = await (await fetch(`${url}/assets/ui.css`)).text();
    assert.match(css, /--mh-accent/);
    assert.match(css, /grid-template-columns/);
  } finally {
    await server.close();
  }
});

test('插件路由：在 404 之前处理，核心 API 仍优先', async () => {
  const routes: import('../src/kernel/plugin/types.ts').PluginWebRoute[] = [
    {
      method: 'GET',
      path: '/api/plugin-ping',
      handler: (_req: unknown, res: any) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pong: true }));
      },
    },
    {
      method: 'GET',
      path: '/api/plugin/:id/ping',
      handler: (req: any, res: any) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: String(req.url).split('/')[3] }));
      },
    },
  ];
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { pluginRoutes: () => routes });
  const { url } = await server.listen();
  try {
    const ping = await fetch(`${url}/api/plugin-ping`);
    assert.equal(ping.status, 200, '插件路由应被处理，而不是落到 404');
    assert.deepEqual(await ping.json(), { pong: true });

    const param = await fetch(`${url}/api/plugin/abc/ping`);
    assert.equal(param.status, 200, ':id 段应被匹配');
    assert.deepEqual(await param.json(), { id: 'abc' });

    const sessions = await fetch(`${url}/api/sessions`);
    assert.equal(sessions.status, 200, '核心路由不能被插件抢走');
  } finally {
    await server.close();
  }
});

test('本地守卫：Host 必须是 loopback，跨站 Origin 被拒', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { port } = await server.listen();
  try {
    const badHost = await rawRequest(port, { path: '/api/sessions', host: 'evil.example' });
    assert.equal(badHost.status, 403);
    assert.match(badHost.body, /Host/);

    const badOrigin = await rawRequest(port, {
      method: 'POST',
      path: '/api/sessions',
      origin: 'http://evil.example',
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);
    assert.match(badOrigin.body, /Origin/);

    const good = await rawRequest(port, {
      method: 'POST',
      path: '/api/sessions',
      origin: `http://127.0.0.1:${port}`,
      body: '{}',
    });
    assert.equal(good.status, 201, '同源请求必须放行');
  } finally {
    await server.close();
  }
});

test('请求体上限：超过 maxBodyBytes 返回 413', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { maxBodyBytes: 1024 });
  const { url } = await server.listen();
  try {
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const response = await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(4096) }),
    });
    assert.equal(response.status, 413);
  } finally {
    await server.close();
  }
});

test('审批白名单 API：添加 / 列表 / 删除', async () => {
  const dir = mkdtempSync(join(root, 'allow-api-'));
  const approvalsPath = join(dir, 'approvals.json');
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { approvalsPath });
  const { url } = await server.listen();
  try {
    const empty = (await (await fetch(`${url}/api/approvals`)).json()) as { rules: unknown[] };
    assert.equal(empty.rules.length, 0);

    const created = await fetch(`${url}/api/approvals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'shell', match: 'pnpm test', note: 'test' }),
    });
    assert.equal(created.status, 201);
    const createdBody = (await created.json()) as { rule: { id: string }; rules: unknown[] };
    assert.equal(createdBody.rules.length, 1);

    const listed = (await (await fetch(`${url}/api/approvals`)).json()) as { rules: Array<{ tool: string; match: string }> };
    assert.equal(listed.rules[0].tool, 'shell');
    assert.equal(listed.rules[0].match, 'pnpm test');

    const removed = await fetch(`${url}/api/approvals/${createdBody.rule.id}`, { method: 'DELETE' });
    assert.equal(removed.status, 200);
    assert.equal(((await removed.json()) as { rules: unknown[] }).rules.length, 0);

    const again = await fetch(`${url}/api/approvals/${createdBody.rule.id}`, { method: 'DELETE' });
    assert.equal(again.status, 404);
  } finally {
    await server.close();
  }
});

test('health：返回 ok / uptime / 会话数', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/health`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as { ok: boolean; uptimeMs: number; sessions: number; running: number };
    assert.equal(body.ok, true);
    assert.ok(body.uptimeMs >= 0);
    assert.equal(body.sessions, 0);
    assert.equal(body.running, 0);
  } finally {
    await server.close();
  }
});

test('静态资源：xterm 可用，页面加载终端脚本', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const js = await fetch(`${url}/assets/xterm.js`);
    assert.equal(js.status, 200);
    assert.ok((await js.text()).length > 1000);
    const css = await fetch(`${url}/assets/xterm.css`);
    assert.equal(css.status, 200);
    const fit = await fetch(`${url}/assets/addon-fit.js`);
    assert.equal(fit.status, 200);
    const html = await (await fetch(`${url}/`)).text();
    assert.ok(html.includes('/assets/xterm.js'));
  } finally {
    await server.close();
  }
});

test('供应商：列表与连接测试路由；外部后端列表', async () => {
  const calls: Array<{ provider: string; model: string }> = [];
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], {
    testProvider: async (provider, model) => {
      calls.push({ provider, model });
      return 'pong';
    },
    externalBackends: () => [{ id: 'codex', command: 'codex', title: 'Codex CLI', available: true }],
  });
  const { url } = await server.listen();
  try {
    const list = await fetch(`${url}/api/providers`);
    assert.equal(list.status, 200);
    const body = (await list.json()) as { providers: Record<string, unknown>; keySet: Record<string, boolean> };
    assert.ok(body.providers.deepseek, '应包含内置 deepseek');
    assert.equal(typeof body.keySet.deepseek, 'boolean');

    const test = await fetch(`${url}/api/providers/test`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'local', model: 'qwen' }),
    });
    assert.equal(test.status, 200);
    assert.deepEqual(await test.json(), { ok: true, text: 'pong' });
    assert.deepEqual(calls, [{ provider: 'local', model: 'qwen' }]);

    const backends = await fetch(`${url}/api/agent-backends`);
    const payload = (await backends.json()) as { backends: Array<{ id: string }> };
    assert.equal(payload.backends[0].id, 'codex');
  } finally {
    await server.close();
  }
});

test('插件配置：PUT 按 schema 入口更新', async () => {
  const updates: Array<{ id: string; config: Record<string, unknown> }> = [];
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], {
    updatePluginConfig: async (id, config) => { updates.push({ id, config }); },
  });
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/plugins/demo/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config: { mode: 'fast' } }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(updates, [{ id: 'demo', config: { mode: 'fast' } }]);
  } finally {
    await server.close();
  }
});

test('插件命令：列表与执行路由', async () => {
  const calls: Array<{ id: string; args: string[] }> = [];
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], {
    commands: () => [{ id: 'demo', description: '示例命令' }],
    runCommand: async (id, args) => { calls.push({ id, args }); },
  });
  const { url } = await server.listen();
  try {
    const list = await fetch(`${url}/api/commands`);
    assert.deepEqual(await list.json(), { commands: [{ id: 'demo', description: '示例命令' }] });
    const run = await fetch(`${url}/api/commands/demo/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ args: ['a', 'b'] }),
    });
    assert.equal(run.status, 200);
    assert.deepEqual(calls, [{ id: 'demo', args: ['a', 'b'] }]);
  } finally {
    await server.close();
  }
});

test('鉴权：/api/* 需要 token（header / Bearer / query），页面注入 token', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { authToken: 'secret-token' });
  const { url } = await server.listen();
  try {
    const denied = await fetch(`${url}/api/sessions`);
    assert.equal(denied.status, 401);
    const header = await fetch(`${url}/api/sessions`, { headers: { 'x-harness-token': 'secret-token' } });
    assert.equal(header.status, 200);
    const bearer = await fetch(`${url}/api/sessions`, { headers: { authorization: 'Bearer secret-token' } });
    assert.equal(bearer.status, 200);
    const query = await fetch(`${url}/api/sessions?token=secret-token`);
    assert.equal(query.status, 200);
    const page = await fetch(`${url}/`);
    const html = await page.text();
    assert.ok(html.includes('window.__HARNESS_TOKEN__ = "secret-token"'), '页面应在正确位置注入访问令牌');
    assert.ok(!html.includes('window.__HARNESS_TOKEN_VALUE__'), '占位符应被替换');
    const assets = await fetch(`${url}/assets/app.js`);
    assert.equal(assets.status, 200, '静态资源不需要 token');
    const i18n = await fetch(`${url}/assets/i18n.js`);
    assert.equal(i18n.status, 200, 'i18n 资源可加载');
  } finally {
    await server.close();
  }
});

test('metrics：会话创建计数与快照路由', async () => {
  const metrics = new Metrics();
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { metrics });
  const { url } = await server.listen();
  try {
    await fetch(`${url}/api/sessions`, { method: 'POST' });
    const response = await fetch(`${url}/api/metrics`);
    assert.equal(response.status, 200);
    const snapshot = (await response.json()) as { ok: boolean; uptimeMs: number; counters: Record<string, number> };
    assert.equal(snapshot.ok, true);
    assert.ok(snapshot.uptimeMs >= 0);
    assert.equal(snapshot.counters['sessions.created'], 1);
  } finally {
    await server.close();
  }
});

test('运行视图：没有接编排器时明确拒绝', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '.harness/x.json' }),
    });
    assert.equal(response.status, 400);
    assert.match(((await response.json()) as { error: string }).error, /编排器/);
  } finally {
    await server.close();
  }
});

test('运行视图：启动任务图 → 状态与账本可查 → SSE 有快照', async () => {
  const runGraph = async (graph: any, onEvent: (event: any) => void, runId: string) => {
    const nodes = graph.nodes.map((node: any) => ({
      nodeId: node.id,
      title: node.title,
      profile: node.profile,
      status: 'passed',
      acceptance: [{ passed: true, summary: '✓ 验收通过' }],
      ledger: { inputTokens: 100, outputTokens: 20, retries: 0, steps: 1 },
    }));
    onEvent({ type: 'run-start', runId: 'r1', nodes: nodes.length });
    for (const node of nodes) {
      onEvent({ type: 'node-start', nodeId: node.nodeId, title: node.title, profile: node.profile });
      onEvent({ type: 'node-end', nodeId: node.nodeId, status: 'passed', ledger: node.ledger });
    }
    onEvent({ type: 'run-end', runId, status: 'completed', ledger: { inputTokens: 200, outputTokens: 40, retries: 0, steps: 2 } });
    return {
      id: runId,
      graphId: graph.id,
      brief: graph.brief,
      status: 'completed',
      nodes,
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      ledger: { inputTokens: 200, outputTokens: 40, retries: 0, steps: 2 },
    };
  };

  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { runGraph });
  const { url } = await server.listen();
  const dir = join(process.cwd(), '.harness', 'test-web');
  mkdirSync(dir, { recursive: true });
  const graphPath = join(dir, `graph-${Date.now()}.json`);
  writeFileSync(
    graphPath,
    JSON.stringify({
      id: 'g1',
      brief: '演示',
      nodes: [
        { id: 'a', title: '一', profile: 'implement', instruction: 'x', dependsOn: [] },
        { id: 'b', title: '二', profile: 'verify', instruction: 'y', dependsOn: ['a'] },
      ],
    }),
    'utf8',
  );

  try {
    const started = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: `.harness/test-web/${graphPath.split(/[\\/]/).pop()}` }),
    });
    assert.equal(started.status, 202);
    const { runId } = (await started.json()) as { runId: string };
    assert.ok(runId);

    // 等执行器把 run 挂上
    let run: any = null;
    for (let i = 0; i < 40; i++) {
      const data = (await (await fetch(`${url}/api/runs`)).json()) as { runs: any[] };
      run = data.runs.find((item) => item.id === runId);
      if (run && run.status === 'completed') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(run, '应该有运行记录');
    assert.equal(run.status, 'completed');
    assert.equal(run.nodes.length, 2);
    assert.equal(run.ledger.inputTokens, 200);
    assert.equal(run.nodes[0].acceptance[0].passed, true);

    const stream = await openAnyStream(`${url}/api/runs/${runId}/stream`);
    const snapshot = await stream.next((event) => event.event === 'snapshot');
    assert.equal(snapshot.data.graph.id, 'g1');
    assert.ok(Array.isArray(snapshot.data.events));
    stream.close();
  } finally {
    await server.close();
  }
});

test('运行视图：账本落盘后重启仍可见，/api/ledger 可聚合', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'srv-')));
  const runDir = mkdtempSync(join(root, 'runs-'));
  const runStore = new RunStore(runDir);
  runStore.save({
    id: 'run_persisted',
    graphId: 'g-old',
    brief: '历史运行',
    status: 'completed',
    nodes: [
      {
        nodeId: 'n1',
        title: '旧节点',
        profile: 'implement',
        status: 'passed',
        acceptance: [],
        ledger: { inputTokens: 1234, outputTokens: 56, retries: 1, steps: 2 },
      },
    ],
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ledger: { inputTokens: 1234, outputTokens: 56, retries: 1, steps: 2 },
  });

  const server = new Server({
    cwd: process.cwd(),
    store,
    model: 'mock',
    runStore,
    runtimeFactory: (session, ui) =>
      new Agent({ session, registry: new ToolRegistry(), llm: new MockAdapter(() => []), model: 'mock', hooks: ui.hooks }),
  });
  const { url } = await server.listen();
  try {
    const { runs } = (await (await fetch(`${url}/api/runs`)).json()) as { runs: any[] };
    const persisted = runs.find((run) => run.id === 'run_persisted');
    assert.ok(persisted, '磁盘上的运行应出现在列表里');
    assert.equal(persisted.persisted, true);
    assert.equal(persisted.ledger.inputTokens, 1234);

    const { summary } = (await (await fetch(`${url}/api/ledger`)).json()) as { summary: any };
    assert.equal(summary.runs, 1);
    assert.equal(summary.inputTokens, 1234);
    assert.equal(summary.byProfile.implement.nodes, 1);
    assert.equal(summary.byProfile.implement.retries, 1);

    // 历史运行也能拿到快照（没有实时事件流）
    const stream = await openAnyStream(`${url}/api/runs/run_persisted/stream`);
    const snapshot = await stream.next((event) => event.event === 'snapshot');
    assert.equal(snapshot.data.run.id, 'run_persisted');
    assert.deepEqual(snapshot.data.events, []);
    stream.close();
  } finally {
    await server.close();
  }
});

test('运行视图：可以为已完成的编排运行启动基线对照', async () => {
  const captured: { graph: any; kind?: string }[] = [];
  const runGraph = async (graph: any, onEvent: (event: any) => void, runId: string, kind?: string) => {
    captured.push({ graph, kind });
    const ledger = { inputTokens: 900, outputTokens: 90, retries: 0, steps: 1 };
    onEvent({ type: 'run-start', runId, nodes: graph.nodes.length });
    onEvent({ type: 'run-end', runId, status: 'completed', ledger });
    return {
      id: runId,
      graphId: graph.id,
      brief: graph.brief,
      status: 'completed',
      kind,
      graph,
      nodes: [
        {
          nodeId: 'baseline',
          title: '单 agent 基线',
          profile: 'implement',
          status: 'passed',
          acceptance: [],
          ledger,
        },
      ],
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      ledger,
    };
  };

  const store = new SessionStore(mkdtempSync(join(root, 'srv-')));
  const runDir = mkdtempSync(join(root, 'runs-'));
  const runStore = new RunStore(runDir);
  const graph = {
    id: 'g1',
    brief: '演示 brief',
    nodes: [
      {
        id: 'n1',
        title: '实现',
        profile: 'implement',
        instruction: '改代码',
        dependsOn: [],
        acceptance: [{ kind: 'cmd', cmd: 'pnpm test' }],
      },
    ],
  } as unknown as import('../src/plugins/workflow/orchestrator/types.ts').TaskGraph;
  runStore.save({
    id: 'run_done',
    graphId: 'g1',
    brief: '演示 brief',
    status: 'completed',
    kind: 'orchestrated',
    graph,
    nodes: [],
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    ledger: { inputTokens: 1000, outputTokens: 100, retries: 0, steps: 2 },
  });

  const server = new Server({
    cwd: process.cwd(),
    store,
    model: 'mock',
    runStore,
    runGraph: runGraph as any,
    baselineProfileId: 'implement',
    runtimeFactory: (session, ui) =>
      new Agent({ session, registry: new ToolRegistry(), llm: new MockAdapter(() => []), model: 'mock', hooks: ui.hooks }),
  });
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/runs/run_done/baseline`, { method: 'POST' });
    assert.equal(response.status, 202);
    const { baselineId } = (await response.json()) as { baselineId: string };
    assert.match(baselineId, /^base_/);

    assert.equal(captured.length, 1);
    assert.equal(captured[0].kind, 'baseline');
    assert.equal(captured[0].graph.nodes.length, 1, '基线只应有一个节点');
    assert.equal(captured[0].graph.nodes[0].instruction, '演示 brief');
    assert.equal(captured[0].graph.nodes[0].acceptance.length, 1, '验收项必须继承');

    // 给不存在的运行跑基线 → 404
    const missing = await fetch(`${url}/api/runs/nope/baseline`, { method: 'POST' });
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});

/* ------------------------------ 任务图编辑器 API ------------------------------ */

test('任务图：页面、列表、读取、保存、校验', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  const path = `.harness/graph-test-${Date.now()}.json`;

  try {
    const page = await fetch(`${url}/graph`);
    assert.equal(page.status, 200);

    const graph = {
      id: 'g1',
      brief: '演示',
      nodes: [
        { id: 'n1', title: '实现', profile: 'implement', instruction: 'x', dependsOn: [] },
        { id: 'n2', title: '验收', profile: 'verify', instruction: 'y', dependsOn: ['n1'] },
      ],
    };

    const saved = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, graph }),
    });
    assert.equal(saved.status, 200);

    const loaded = (await (await fetch(`${url}/api/graphs?path=${encodeURIComponent(path)}`)).json()) as {
      graph: { nodes: Array<{ id: string }> };
    };
    assert.equal(loaded.graph.nodes.length, 2);

    const list = (await (await fetch(`${url}/api/graphs`)).json()) as { graphs: Array<{ path: string }> };
    assert.ok(list.graphs.some((item) => item.path === path), '列表里应出现刚保存的图');

    // role 引用了未知工具必须被拒
    const invalid = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path,
        graph: {
          ...graph,
          nodes: [{
            ...graph.nodes[0],
            role: { name: 'x', tools: ['bogus'], scope: { read: ['**'], write: [] } },
          }],
        },
      }),
    });
    assert.equal(invalid.status, 400);
    assert.match(((await invalid.json()) as { error: string }).error, /未知工具/);

    // 悬空依赖要被拒
    const forward = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path,
        graph: { ...graph, nodes: [{ id: 'a', title: 'a', profile: 'implement', instruction: 'x', dependsOn: ['b'] }] },
      }),
    });
    assert.equal(forward.status, 400);
  } finally {
    await server.close();
  }
});

test('任务图：连线允许依赖数组后面的节点，但环/自依赖被拒', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  const path = `.harness/graph_forward_${Date.now().toString(36)}.json`;
  const node = (id: string, dependsOn: string[]) => ({
    id, title: id, profile: 'implement', instruction: 'x', dependsOn,
  });
  try {
    // a 依赖后面的 b：画布上"从后往前连"是合法的，执行器会拓扑排序
    const forward = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, graph: { id: 'g', brief: 'x', nodes: [node('a', ['b']), node('b', [])] } }),
    });
    assert.equal(forward.status, 200);
    const saved = (await forward.json()) as { graph: { nodes: Array<{ id: string; dependsOn: string[] }> } };
    assert.deepEqual(saved.graph.nodes[0].dependsOn, ['b'], '连线不能被保存过程丢掉');

    const cycle = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, graph: { id: 'g', brief: 'x', nodes: [node('a', ['b']), node('b', ['a'])] } }),
    });
    assert.equal(cycle.status, 400);
    assert.match(((await cycle.json()) as { error: string }).error, /存在环/);

    const self = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, graph: { id: 'g', brief: 'x', nodes: [node('a', ['a'])] } }),
    });
    assert.equal(self.status, 400);
    assert.match(((await self.json()) as { error: string }).error, /不能依赖自己/);
  } finally {
    await server.close();
  }
});

test('任务图：从 brief 生成（走注入的计划器）', async () => {
  const planBrief = async (brief: string) => ({
    id: 'graph_planned',
    brief,
    nodes: [{ id: 'n1', title: '直接完成', profile: 'implement', instruction: brief, dependsOn: [] }],
  });
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { planBrief });
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/graphs/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ brief: '解释一下缓存失效时机' }),
    });
    assert.equal(response.status, 200);
    const data = (await response.json()) as { path: string; graph: { nodes: unknown[] } };
    assert.equal(data.graph.nodes.length, 1);
    assert.match(data.path, /graph_planned\.json$/);
    assert.ok(existsSync(join(process.cwd(), data.path)), '生成的图应落盘');
  } finally {
    await server.close();
  }
});

test('任务图：没接计划器时明确拒绝', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const response = await fetch(`${url}/api/graphs/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ brief: 'x' }),
    });
    assert.equal(response.status, 400);
    assert.match(((await response.json()) as { error: string }).error, /计划器/);
  } finally {
    await server.close();
  }
});

test('Agent 页：工具目录、环境探测', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const page = await fetch(`${url}/editor`);
    assert.equal(page.status, 200);

    const catalog = (await (await fetch(`${url}/api/tool-catalog`)).json()) as {
      tools: Array<{ id: string; tokensApprox: number }>;
    };
    // 工具目录必须与 TOOL_IDS 一致（新增工具时这里会提醒）
    assert.equal(catalog.tools.length, TOOL_IDS.length);
    assert.ok(catalog.tools.every((tool) => tool.tokensApprox > 0));
    assert.ok(catalog.tools.some((tool) => tool.id === 'shell'));
    assert.ok(!catalog.tools.some((tool) => tool.id === 'pwsh' || tool.id === 'bash'));
    assert.ok(catalog.tools.some((tool) => tool.id === 'exports'));

    const env = (await (await fetch(`${url}/api/env`)).json()) as { env: { shell: { kind: string } }; text: string };
    assert.ok(env.env.shell.kind);
    assert.match(env.text, /项目环境/);
  } finally {
    await server.close();
  }
});

test('并行审批：同一批两个需批准调用各自成一张卡，单独放行不影响另一个', async () => {
  let step = 0;
  const responder = () => {
    step++;
    // 第一步：两个都需要批准的调用；之后收尾，避免 Mock 无限重复同一批调用
    if (step === 1) {
      return [
        { kind: 'tool-call', index: 0, id: 'c1', name: 'danger', argumentsDelta: JSON.stringify({ command: 'a' }) },
        { kind: 'tool-call', index: 1, id: 'c2', name: 'danger', argumentsDelta: JSON.stringify({ command: 'b' }) },
        { kind: 'finish', reason: 'tool-calls' },
      ] satisfies StreamChunk[];
    }
    return [
      { kind: 'text', delta: '都做完了' },
      { kind: 'finish', reason: 'stop' },
    ] satisfies StreamChunk[];
  };

  const { server } = startServer([], { requiresApproval: true, responder });
  const { url } = await server.listen();
  try {
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const stream = await openStream(url, id);
    await stream.next((event) => event.event === 'history');

    await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '跑两个危险命令' }),
    });

    // 两个危险调用在 batch 里是串行执行的（非并发安全），所以先放行第一个，
    // 第二个的审批请求才会出现 —— 这正好验证"槽位不是一个全局变量"
    const first = await stream.next((event) => event.event === 'approval');
    const allowed = await fetch(`${url}/api/sessions/${id}/approval/${first.data.callId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    assert.equal(allowed.status, 200);

    const second = await stream.next((event) => event.event === 'approval');
    assert.notEqual(first.data.callId, second.data.callId, '两个调用不能共用一个审批槽位');

    const allowedSecond = await fetch(`${url}/api/sessions/${id}/approval/${second.data.callId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'allow' }),
    });
    assert.equal(allowedSecond.status, 200);

    const results: string[] = [];
    for (;;) {
      const event = await stream.next((event) => event.event === 'tool-result' || event.event === 'status');
      if (event.event === 'tool-result') {
        results.push(event.data.result.content);
        if (results.length === 2) break;
      }
    }
    assert.deepEqual(results.sort(), ['ran a', 'ran b']);
    stream.close();
  } finally {
    await server.close();
  }
});

test('运行视图：SSE 推实时事件，跑完推 run-done（前端不用轮询）', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ledger = { inputTokens: 10, outputTokens: 2, retries: 0, steps: 1 };

  const runGraph = async (graph: any, onEvent: (event: any) => void, runId: string) => {
    onEvent({ type: 'run-start', runId, nodes: graph.nodes.length });
    const node = graph.nodes[0];
    onEvent({ type: 'node-start', nodeId: node.id, title: node.title, profile: node.profile });
    onEvent({ type: 'node-text', nodeId: node.id, delta: '半成品' });
    await gate;
    onEvent({ type: 'acceptance', nodeId: node.id, passed: true, summary: '✓ 验收通过' });
    onEvent({ type: 'node-end', nodeId: node.id, status: 'passed', ledger });
    onEvent({ type: 'run-end', runId, status: 'completed', ledger });
    return {
      id: runId,
      graphId: graph.id,
      brief: graph.brief,
      status: 'completed',
      nodes: [{ nodeId: node.id, title: node.title, profile: node.profile, status: 'passed', acceptance: [], ledger }],
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      ledger,
    };
  };

  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], { runGraph });
  const { url } = await server.listen();
  const graphPath = `.harness/test-web/stream-${Date.now()}.json`;
  writeFileSync(
    join(process.cwd(), graphPath),
    JSON.stringify({ id: 'g1', brief: '实时演示', nodes: [{ id: 'n1', title: '一', profile: 'implement', instruction: 'x', dependsOn: [] }] }),
    'utf8',
  );

  try {
    const started = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: graphPath }),
    });
    assert.equal(started.status, 202);
    const { runId } = (await started.json()) as { runId: string };

    const stream = await openAnyStream(`${url}/api/runs/${runId}/stream`);
    const snapshot = await stream.next((event) => event.event === 'snapshot');
    assert.equal(snapshot.data.status, 'running');
    assert.ok(snapshot.data.events.length >= 3, '快照里应带上已经发生的事件');
    assert.ok(snapshot.data.events.some((event: any) => event.type === 'node-text' && event.delta === '半成品'));

    release();
    const ended = await stream.next((event) => event.event === 'run-event' && event.data.type === 'node-end');
    assert.equal(ended.data.status, 'passed');
    const done = await stream.next((event) => event.event === 'run-done');
    assert.equal(done.data.status, 'completed');
    stream.close();
  } finally {
    await server.close();
  }
});

test('运行视图：坏 JSON / 缺 path 的任务图不启动', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }], {
    runGraph: async () => {
      throw new Error('不应该被调用');
    },
  });
  const { url } = await server.listen();
  const ghost = `.harness/test-web/ghost-${Date.now()}.json`;
  const broken = `.harness/test-web/broken-${Date.now()}.json`;
  writeFileSync(
    join(process.cwd(), ghost),
    JSON.stringify({ id: 'g', brief: 'x', nodes: [{ id: 'n1', title: 't', profile: 'ghost', instruction: 'x', dependsOn: [] }] }),
    'utf8',
  );
  writeFileSync(join(process.cwd(), broken), '{ not json', 'utf8');

  try {
    const unknown = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: ghost }),
    });
    assert.equal(unknown.status, 202);

    const bad = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: broken }),
    });
    assert.equal(bad.status, 400);

    const noPath = await fetch(`${url}/api/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(noPath.status, 400);
    assert.match(((await noPath.json()) as { error: string }).error, /path 不能为空/);

    // 坏 JSON 请求体不能被吞成"text 不能为空"
    const { id } = (await (await fetch(`${url}/api/sessions`, { method: 'POST' })).json()) as { id: string };
    const invalid = await fetch(`${url}/api/sessions/${id}/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ oops',
    });
    assert.equal(invalid.status, 400);
    assert.match(((await invalid.json()) as { error: string }).error, /JSON/);
  } finally {
    await server.close();
  }
});

test('任务图保存：不带 path 时落到 .harness/', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  try {
    const graph = {
      id: `g_${Date.now().toString(36)}`,
      brief: '默认路径',
      nodes: [{ id: 'n1', title: '实现', profile: 'implement', instruction: 'x', dependsOn: [] }],
    };
    const saved = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ graph }),
    });
    assert.equal(saved.status, 200);
    const data = (await saved.json()) as { path: string };
    assert.match(data.path, /^\.harness\/graph_[a-z0-9]+\.json$/, `默认路径应是 .harness 下的图：${data.path}`);
    assert.ok(existsSync(join(process.cwd(), data.path)));
    assert.deepEqual(
      JSON.parse(readFileSync(join(process.cwd(), data.path), 'utf8')).nodes.length,
      1,
    );
  } finally {
    await server.close();
  }
});

test('任务图校验使用内联 role，不再依赖 profile 列表', async () => {
  const { server } = startServer([{ kind: 'finish', reason: 'stop' }]);
  const { url } = await server.listen();
  const path = `.harness/test-web/late-${Date.now()}.json`;
  const role = { name: 'late', tools: ['read'], scope: { read: ['**'], write: [] } };
  const graph = {
    id: 'g',
    brief: 'x',
    nodes: [{ id: 'n1', title: 't', profile: 'late', role, instruction: 'x', dependsOn: [] }],
  };
  try {
    const saved = await fetch(`${url}/api/graphs`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path, graph }),
    });
    assert.equal(saved.status, 200);
    const loaded = (await (await fetch(`${url}/api/graphs?path=${encodeURIComponent(path)}`)).json()) as {
      graph: { nodes: Array<{ role: { name: string } }> };
    };
    assert.equal(loaded.graph.nodes[0].role.name, 'late');
  } finally {
    await server.close();
  }
});

