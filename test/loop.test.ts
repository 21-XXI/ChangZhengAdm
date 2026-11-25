import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Agent } from '../src/kernel/agent.ts';
import type { LlmAdapter, StreamChunk } from '../src/kernel/events.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { defineTool, ToolRegistry } from '../src/kernel/tools/registry.ts';
import { TokenMeter } from '../src/kernel/tokens.ts';

const root = join(process.cwd(), '.harness', 'test-sessions');
mkdirSync(root, { recursive: true });

function freshStore(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'loop-')));
}

function registryWithRead(log: string[]): ToolRegistry {
  const registry = new ToolRegistry();
  registry.register(
    defineTool<{ path: string }>({
      name: 'read',
      description: '读文件',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
      isConcurrencySafe: () => true,
      run: async (args) => {
        log.push(args.path);
        return { path: args.path, content: 'FAKE FILE BODY' };
      },
      render: (_args, value) => (value as { content: string }).content,
    }),
  );
  return registry;
}

test('一轮两步骤：工具调用 → 结果回灌 → 模型收尾', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });

  const readLog: string[] = [];
  const llm = new MockAdapter((req) => {
    const last = req.messages[req.messages.length - 1];
    if (last && last.role === 'tool') {
      return [
        { kind: 'text', delta: '读完了，是 FAKE FILE BODY。' },
        { kind: 'usage', input: 50, output: 10 },
        { kind: 'finish', reason: 'stop' },
      ];
    }
    return [
      { kind: 'text', delta: '我先读一下。' },
      {
        kind: 'tool-call',
        index: 0,
        id: 'call_1',
        name: 'read',
        argumentsDelta: JSON.stringify({ path: 'a.txt' }),
      },
      { kind: 'usage', input: 40, output: 12 },
      { kind: 'finish', reason: 'tool-calls' },
    ];
  });

  const agent = new Agent({
    session,
    registry: registryWithRead(readLog),
    llm,
    model: 'mock',
  });

  await agent.send('看看 a.txt');
  await agent.waitIdle();

  assert.deepEqual(readLog, ['a.txt']);
  assert.deepEqual(
    session.events.map((event) => event.type),
    [
      'system/message',
      'turn/start',
      'user/message',
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ],
  );

  const messages = session.deriveMessages();
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool', 'assistant'],
  );
  assert.equal(messages[2].toolCalls?.[0].id, 'call_1');
  assert.equal(messages[3].content, 'FAKE FILE BODY');
  assert.equal(messages[4].content, '读完了，是 FAKE FILE BODY。');

  const reason = agent.lastTurn?.reason;
  assert.deepEqual(reason, { kind: 'complete' });
  assert.equal(agent.lastTurn?.steps, 2);

  // 落盘并且可以完整回放
  const reopened = Session.open(store, session.id);
  assert.deepEqual(reopened.deriveMessages(), messages);
  assert.equal(reopened.events.length, session.events.length);
});

test('中断：保留已交付文本，丢弃半截工具调用，轮次标记 aborted', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });

  const hanging: LlmAdapter = {
    id: 'hang',
    async *stream(req) {
      yield { kind: 'text', delta: '半句话' } satisfies StreamChunk;
      await new Promise<void>((resolve) => {
        if (req.signal.aborted) resolve();
        else req.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      yield { kind: 'finish', reason: 'aborted', error: undefined } satisfies StreamChunk;
    },
  };

  const agent = new Agent({ session, registry: registryWithRead([]), llm: hanging, model: 'mock' });
  const running = agent.send('说点什么');
  await new Promise((resolve) => setTimeout(resolve, 40));
  agent.abort('user');
  await running;

  assert.deepEqual(agent.lastTurn?.reason, { kind: 'aborted', reason: 'user' });

  const assistant = session.events.find((event) => event.type === 'assistant/message');
  assert.ok(assistant, '应保留中断前的 assistant 消息');
  assert.equal(assistant.data.interrupted, true);
  assert.equal(assistant.data.message.content, '半句话');
  assert.equal(assistant.data.message.toolCalls, undefined);

  // 没有任何未配对的 tool/call
  const calls = session.events.filter((event) => event.type === 'tool/call');
  assert.equal(calls.length, 0);

  const turnEnd = session.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd?.data.reason, { kind: 'aborted', reason: 'user' });
});

test('运行中插话：next-step 输入在下一步生效', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });

  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const adapter: LlmAdapter = {
    id: 'gated',
    async *stream(req) {
      const last = req.messages[req.messages.length - 1];
      if (last?.role === 'tool') {
        yield { kind: 'text', delta: '收到插话，收尾。' };
        yield { kind: 'finish', reason: 'stop' };
        return;
      }
      if (req.messages.some((message) => message.role === 'tool')) {
        yield { kind: 'text', delta: '按插话调整后收尾。' };
        yield { kind: 'finish', reason: 'stop' };
        return;
      }
      // 第一响应：先触发一个工具，制造"跑到一半"的窗口
      release?.();
      yield { kind: 'tool-call', index: 0, id: 'call_1', name: 'read', argumentsDelta: '{"path":"a.txt"}' };
      yield { kind: 'finish', reason: 'tool-calls' };
    },
  };

  const agent = new Agent({ session, registry: registryWithRead([]), llm: adapter, model: 'mock' });
  const running = agent.send('开始');
  await gate;
  await agent.steer('先别改，只读');
  await running;

  const userMessages = session.events.filter((event) => event.type === 'user/message');
  assert.equal(userMessages.length, 2);
  assert.equal(userMessages[1].data.content, '先别改，只读');
});

test('没有 token 上限：只受步数闸门约束，用量照记', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });

  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: 'ping',
      description: '无副作用',
      parameters: { type: 'object', properties: {} },
      run: async () => 'pong',
    }),
  );

  const llm = new MockAdapter(() => [
    { kind: 'tool-call', index: 0, id: `call_${Math.random()}`, name: 'ping', argumentsDelta: '{}' },
    { kind: 'usage', input: 100, output: 5 },
    { kind: 'finish', reason: 'tool-calls' },
  ]);

  const agent = new Agent({ session, registry, llm, model: 'mock', maxSteps: 4 });
  await agent.send('一直做');
  await agent.waitIdle();

  const reason = agent.lastTurn?.reason;
  assert.equal(reason?.kind, 'error');
  assert.match((reason as { message: string }).message, /最大步数 4/);
  assert.equal(agent.lastTurn?.steps, 4, '输入 token 再大也不会中途被预算掐断');

  const usage = session.events
    .filter((event) => event.type === 'assistant/message')
    .reduce((sum, event) => sum + (event.data.usage?.inputTokens ?? 0), 0);
  assert.equal(usage, 400, '每一步的 usage 照常记账');
});

test('推理强度：运行期 getter 的变化会带进下一次请求', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  const seen: Array<string | undefined> = [];
  const llm = new MockAdapter((req) => {
    seen.push(req.reasoningEffort);
    return [{ kind: 'text', delta: '好' }, { kind: 'finish', reason: 'stop' }];
  });
  let effort: 'low' | 'medium' | 'high' = 'low';
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm,
    model: 'mock',
    getReasoningEffort: () => effort,
  });

  await agent.send('第一轮');
  await agent.waitIdle();
  effort = 'high';
  await agent.send('第二轮');
  await agent.waitIdle();

  assert.deepEqual(seen, ['low', 'high']);
});

test('上下文压力超阈值：先自动压缩，再发本次请求', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  for (let i = 1; i <= 5; i++) {
    session.append('user/message', { content: `第 ${i} 轮：` + '问'.repeat(300) });
    session.append('assistant/message', {
      turn: i,
      step: 1,
      message: { role: 'assistant', content: '答'.repeat(300) },
    });
  }
  session.flush(true);

  const llm = new MockAdapter((req) => {
    const isSummaryRequest = req.messages[0]?.content?.includes('对话压缩器');
    if (isSummaryRequest) {
      return [
        { kind: 'text', delta: '摘要：用户已经聊了五轮，都在测试上下文压缩。' },
        { kind: 'finish', reason: 'stop' },
      ];
    }
    return [
      { kind: 'text', delta: '好的。' },
      { kind: 'usage', input: 120, output: 4 },
      { kind: 'finish', reason: 'stop' },
    ];
  });

  const summaries: string[] = [];
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm,
    model: 'mock',
    meter: new TokenMeter(),
    compaction: { enabled: true, contextWindow: 300, thresholdRatio: 0.5, retainRatio: 0.2 },
    onCompact: (result) => summaries.push(result.summary ?? ''),
  });

  await agent.send('继续');
  await agent.waitIdle();

  assert.equal(summaries.length, 1, '应该触发一次压缩');
  const surface = session.deriveMessages();
  assert.equal(surface[0].role, 'system');
  assert.match(surface[1].content, /^摘要：/);
  assert.equal(surface[surface.length - 1].content, '好的。');
});

/* -------------------------------- 模型重试 -------------------------------- */

function scriptedAdapter(scripts: StreamChunk[][]): { adapter: LlmAdapter; calls: () => number } {
  let calls = 0;
  return {
    adapter: {
      id: 'scripted',
      async *stream() {
        const script = scripts[Math.min(calls, scripts.length - 1)];
        calls += 1;
        for (const chunk of script) yield chunk;
      },
    },
    calls: () => calls,
  };
}

test('模型重试：可重试错误且没有输出时重试，最终成功', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  const { adapter, calls } = scriptedAdapter([
    [{ kind: 'finish', reason: 'error', error: { code: 'HTTP_429', message: 'rate limited', retryable: true } }],
    [{ kind: 'text', delta: '重试成功' }, { kind: 'finish', reason: 'stop' }],
  ]);
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm: adapter,
    model: 'mock',
    retry: { attempts: 2, baseDelayMs: 1 },
  });

  await agent.send('hi');
  assert.equal(calls(), 2, '应重试一次');
  const assistant = session.events.filter((event) => event.type === 'assistant/message');
  assert.equal((assistant[0].data as { message: { content: string } }).message.content, '重试成功');
});

test('模型重试：不可重试错误 / 已有部分输出时不重试', async () => {
  const store = freshStore();
  const fatalSession = Session.create(store, { cwd: process.cwd() });
  fatalSession.append('system/message', { content: 'sys' });
  const fatal = scriptedAdapter([
    [{ kind: 'finish', reason: 'error', error: { code: 'HTTP_401', message: 'bad key', retryable: false } }],
  ]);
  const fatalAgent = new Agent({
    session: fatalSession,
    registry: new ToolRegistry(),
    llm: fatal.adapter,
    model: 'mock',
    retry: { attempts: 2, baseDelayMs: 1 },
  });
  await fatalAgent.send('hi');
  assert.equal(fatal.calls(), 1, '不可重试错误不能重试');

  const partialSession = Session.create(store, { cwd: process.cwd() });
  partialSession.append('system/message', { content: 'sys' });
  const partial = scriptedAdapter([
    [
      { kind: 'text', delta: '已经说了一半' },
      { kind: 'finish', reason: 'error', error: { code: 'STREAM_ERROR', message: 'boom', retryable: true } },
    ],
  ]);
  const partialAgent = new Agent({
    session: partialSession,
    registry: new ToolRegistry(),
    llm: partial.adapter,
    model: 'mock',
    retry: { attempts: 2, baseDelayMs: 1 },
  });
  await partialAgent.send('hi');
  assert.equal(partial.calls(), 1, '已经输出过就不能重试，否则会重复');
});

