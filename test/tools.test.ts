import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defineTool, ToolRegistry } from '../src/kernel/tools/registry.ts';
import type { ToolCallInput, ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool, validateArgs } from '../src/kernel/tools/pipeline.ts';
import { executeBatch } from '../src/kernel/tools/executor.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function context(signal?: AbortSignal): ToolContext {
  return {
    signal: signal ?? new AbortController().signal,
    sessionId: 'sess_test',
    cwd: process.cwd(),
    callId: 'call_test',
  };
}

function callOf(name: string, args: Record<string, unknown> = {}): ToolCallInput {
  return { callId: `call_${name}`, name, arguments: JSON.stringify(args) };
}

test('注册表拒绝重名，schema 只暴露白名单字段', () => {
  const registry = new ToolRegistry();
  const tool = defineTool({
    name: 'echo',
    description: '回显',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    run: async (args: { text: string }) => args.text,
  });
  registry.register(tool);
  assert.throws(() => registry.register(tool), /工具重名/);

  const [schema] = registry.schemas();
  assert.deepEqual(Object.keys(schema).sort(), ['description', 'name', 'parameters']);
  assert.equal((schema as unknown as Record<string, unknown>).run, undefined);
});

test('参数校验：缺必填 / 类型不对 / 非法 JSON', async () => {
  const registry = new ToolRegistry();
  const tool = defineTool({
    name: 'echo',
    description: '回显',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' }, level: { type: 'number' } },
      required: ['text'],
    },
    run: async (args: { text: string }) => args.text,
  });
  registry.register(tool);

  assert.equal(validateArgs(tool, {}), '缺少必填参数：text');
  assert.equal(validateArgs(tool, { text: 'a', level: 'high' }), '参数 level 类型应为 number，收到 string');

  const missing = await runTool(tool, { callId: 'c', name: 'echo', arguments: '{}' }, context());
  assert.equal(missing.isError, true);
  assert.match(missing.content, /INVALID_ARGS/);

  const broken = await runTool(tool, { callId: 'c', name: 'echo', arguments: '{oops' }, context());
  assert.match(broken.content, /INVALID_ARGS/);
});

test('render 决定模型看到什么，value 保持结构化', async () => {
  const tool = defineTool({
    name: 'stat',
    description: '统计',
    parameters: { type: 'object', properties: {} },
    run: async () => ({ files: 3, lines: 120 }),
    render: (_args, value) => {
      const v = value as { files: number; lines: number };
      return `${v.files} 个文件，共 ${v.lines} 行`;
    },
  });

  const result = await runTool(tool, callOf('stat'), context());
  assert.equal(result.isError, false);
  assert.equal(result.content, '3 个文件，共 120 行');
});

test('pre 钩子可以拒绝；ask 在没有审批通道时一律拒绝', async () => {
  const tool = defineTool({
    name: 'danger',
    description: '危险操作',
    parameters: { type: 'object', properties: {} },
    run: async () => 'done',
  });

  const denied = await runTool(tool, callOf('danger'), context(), {
    preExecute: () => ({ kind: 'deny', reason: '不在白名单' }),
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content, /TOOL_DENIED/);

  const asked = await runTool(tool, callOf('danger'), context(), {
    preExecute: () => ({ kind: 'ask', displayReason: '要删目录' }),
  });
  assert.equal(asked.isError, true);
  assert.match(asked.content, /APPROVAL_UNAVAILABLE/);
});

test('工具不理会 signal 也不会挂死整轮（超时兜底）', async () => {
  const tool = defineTool({
    name: 'slow',
    description: '慢工具',
    parameters: { type: 'object', properties: {} },
    timeoutMs: 30,
    run: async () => {
      await sleep(300);
      return 'too late';
    },
  });

  const started = Date.now();
  const result = await runTool(tool, callOf('slow'), context());
  const elapsed = Date.now() - started;

  assert.equal(result.isError, true);
  assert.match(result.content, /TOOL_TIMEOUT/);
  assert.ok(elapsed < 250, `应在超时后立刻返回，实际 ${elapsed}ms`);
});

test('并发安全的一起跑，不安全的独占成屏障，结果按调用顺序回收', async () => {
  const registry = new ToolRegistry();
  const timeline: string[] = [];

  const make = (name: string, ms: number, safe: boolean) =>
    defineTool({
      name,
      description: name,
      parameters: { type: 'object', properties: {} },
      isConcurrencySafe: () => safe,
      run: async () => {
        timeline.push(`${name}:start`);
        await sleep(ms);
        timeline.push(`${name}:end`);
        return name;
      },
    });

  registry.register(make('a', 60, true));
  registry.register(make('b', 10, true));
  registry.register(make('c', 20, false));
  registry.register(make('d', 10, true));

  const calls = [
    { callId: '1', name: 'a', arguments: '{}' },
    { callId: '2', name: 'b', arguments: '{}' },
    { callId: '3', name: 'c', arguments: '{}' },
    { callId: '4', name: 'd', arguments: '{}' },
  ];

  const started = Date.now();
  const results = await executeBatch(calls, registry, { signal: context().signal, makeContext: () => context() });
  const elapsed = Date.now() - started;

  assert.deepEqual(
    results.map((r) => r.name),
    ['a', 'b', 'c', 'd'],
  );
  // a 与 b 并发：总耗时明显小于串行
  assert.ok(elapsed < 130, `a+b 应并发执行，实际 ${elapsed}ms`);
  // 独占的 c 落在 a/b 之后、d 之前
  assert.ok(timeline.indexOf('c:start') > timeline.indexOf('b:end'));
  assert.ok(timeline.indexOf('c:end') < timeline.indexOf('d:start'));
});

test('取消后未分发的调用补 ABORTED_BEFORE_DISPATCH', async () => {
  const registry = new ToolRegistry();
  registry.register(
    defineTool({
      name: 'slow',
      description: '慢',
      parameters: { type: 'object', properties: {} },
      isConcurrencySafe: () => false,
      run: async () => {
        await sleep(50);
        return 'ok';
      },
    }),
  );

  const controller = new AbortController();
  controller.abort();
  const results = await executeBatch(
    [
      { callId: '1', name: 'slow', arguments: '{}' },
      { callId: '2', name: 'missing', arguments: '{}' },
    ],
    registry,
    { signal: controller.signal, makeContext: () => context(controller.signal) },
  );

  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.match(result.content, /ABORTED_BEFORE_DISPATCH/);
  }
});

