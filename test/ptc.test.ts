/**
 * PTC 运行时与 ptc 工具：
 *
 * - 程序能拿到的只有 tools.*（没有 process / require），结果必须是无损 JSON；
 * - 失败是结果字段（timeout/abort/invalid-output/output-limit/protocol/exception），
 *   不能和"程序成功"混为一谈；
 * - ptc 工具把每次内部调用记进 calls 清单，模型可见面仍然只有一条工具结果。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessError } from '../src/kernel/ids.ts';
import type { ToolContext } from '../src/kernel/tools/registry.ts';
import { defineTool } from '../src/kernel/tools/registry.ts';
import { createFileTools } from '../src/plugins/core/tools/files.ts';
import { createPtcTool, ensurePtcTool } from '../src/plugins/workflow/ptc/ptc.ts';
import { renderPtcResult, runPtcProgram } from '../src/plugins/workflow/ptc/runtime.ts';

const root = join(process.cwd(), '.harness', 'test-ptc');
mkdirSync(root, { recursive: true });

function ctx(cwd = root): ToolContext {
  return { signal: new AbortController().signal, sessionId: 'sess_test', cwd, callId: 'call_test' };
}

test('程序：返回值 / 日志 / 调用记录 / 顶层 await', async () => {
  const seen: unknown[] = [];
  const result = await runPtcProgram({
    program: [
      'const a = await tools.echo({ value: 1 });',
      'const b = await tools.echo({ value: 2 });',
      'console.log("看到", a.value + b.value);',
      'return { total: a.value + b.value };',
    ].join('\n'),
    bindings: {
      echo: async (args) => {
        seen.push(args);
        return { value: (args as { value: number }).value };
      },
    },
  });

  assert.equal(result.error, undefined);
  assert.equal(result.returned, true);
  assert.deepEqual(result.value, { total: 3 });
  assert.deepEqual(result.logs, ['看到 3']);
  // 参数跨越 vm 边界，原型属于另一个 realm：按 JSON 比较
  assert.equal(JSON.stringify(seen), JSON.stringify([{ value: 1 }, { value: 2 }]));
  assert.deepEqual(result.calls.map((call) => [call.name, call.ok]), [
    ['echo', true],
    ['echo', true],
  ]);
});

test('程序里没有 process / require / eval；只能通过 tools.* 产生副作用', async () => {
  const result = await runPtcProgram({
    program: [
      'const probe = {',
      '  process: typeof process,',
      '  require: typeof require,',
      '  evalDisabled: (() => { try { return typeof eval("1"); } catch (err) { return "blocked"; } })(),',
      '};',
      'return probe;',
    ].join('\n'),
    bindings: {},
  });

  assert.equal(result.error, undefined);
  assert.deepEqual(result.value, { process: 'undefined', require: 'undefined', evalDisabled: 'blocked' });
});

test('失败分类：exception / timeout / abort / invalid-output / output-limit / protocol', async () => {
  const exception = await runPtcProgram({ program: 'throw new Error("boom")', bindings: {} });
  assert.equal(exception.error?.kind, 'exception');
  assert.match(exception.error?.message ?? '', /boom/);

  const timeout = await runPtcProgram({ program: 'await new Promise(() => {});', bindings: {}, timeoutMs: 40 });
  assert.equal(timeout.error?.kind, 'timeout');

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  const aborted = await runPtcProgram({
    program: 'await new Promise(() => {});',
    bindings: {},
    signal: controller.signal,
  });
  assert.equal(aborted.error?.kind, 'abort');

  const invalid = await runPtcProgram({ program: 'return () => 1;', bindings: {} });
  assert.equal(invalid.error?.kind, 'invalid-output');

  const tooLarge = await runPtcProgram({
    program: 'return "x".repeat(500);',
    bindings: {},
    maxResultChars: 100,
  });
  assert.equal(tooLarge.error?.kind, 'output-limit');

  const tooMany = await runPtcProgram({
    program: 'await tools.echo({}); await tools.echo({}); await tools.echo({}); return 1;',
    bindings: { echo: async () => ({ ok: true }) },
    maxCalls: 2,
  });
  assert.equal(tooMany.error?.kind, 'protocol');
  assert.match(tooMany.error?.message ?? '', /上限 2/);
});

test('失败时仍然带回日志与调用记录（模型据此自我修正）', async () => {
  const result = await runPtcProgram({
    program: 'console.log("先试试"); await tools.echo({}); throw new Error("后失败");',
    bindings: { echo: async () => ({ ok: true }) },
  });
  assert.equal(result.error?.kind, 'exception');
  assert.deepEqual(result.logs, ['先试试']);
  assert.equal(result.calls.length, 1);

  const text = renderPtcResult(result);
  assert.match(text, /失败（exception）/);
  assert.match(text, /先试试/);
  assert.match(text, /1\. echo/);
});

test('ptc 工具：真的调用 read，返回结构化结果并记录调用', async () => {
  const dir = mkdtempSync(join(root, 'tool-'));
  writeFileSync(join(dir, 'a.txt'), '第一行\n第二行\n');
  writeFileSync(join(dir, 'b.txt'), 'B1\nB2\n');
  const { readTool } = createFileTools();

  const tool = createPtcTool({ getTools: () => [readTool] });
  const value = (await tool.run(
    {
      program: [
        'const a = await tools.read({ path: "a.txt" });',
        'const b = await tools.read({ path: "b.txt" });',
        'return { first: a.lines[0], second: b.lines[0], total: a.totalLines + b.totalLines };',
      ].join('\n'),
    },
    ctx(dir),
  )) as { value: unknown; calls: Array<{ name: string; ok: boolean }>; returned: boolean };

  assert.deepEqual(value.value, { first: '第一行', second: 'B1', total: 6 });
  assert.equal(value.returned, true);
  assert.deepEqual(value.calls.map((call) => [call.name, call.ok]), [
    ['read', true],
    ['read', true],
  ]);
  assert.match(tool.render?.({ program: '' }, value) ?? '', /2 次工具调用/);
});

test('ptc 工具：需要审批的工具不暴露给程序；失败抛带错误码与日志的 HarnessError', async () => {
  const danger = defineTool({
    name: 'danger',
    description: '需要审批',
    parameters: { type: 'object', properties: {} },
    requiresApproval: true,
    run: async () => ({ ran: true }),
  });
  const echo = defineTool({
    name: 'echo',
    description: '回显',
    parameters: { type: 'object', properties: {} },
    run: async () => ({ ok: true }),
  });

  const tool = createPtcTool({ getTools: () => [danger, echo] });
  const probe = (await tool.run(
    { program: 'return { danger: typeof tools.danger, echo: typeof tools.echo };' },
    ctx(),
  )) as { value: unknown };
  assert.deepEqual(probe.value, { danger: 'undefined', echo: 'function' });

  await assert.rejects(
    () => tool.run({ program: 'console.log("开始"); await tools.echo({}); throw new Error("坏了");' }, ctx()),
    (err: unknown) => {
      assert.ok(err instanceof HarnessError);
      assert.equal(err.code, 'PTC_EXCEPTION');
      assert.match(err.message, /开始/);
      assert.match(err.message, /坏了/);
      return true;
    },
  );
});

test('ensurePtcTool：只在需要时补一次，且程序能看到同一份工具清单', async () => {
  const echo = defineTool({
    name: 'echo',
    description: '回显',
    parameters: { type: 'object', properties: {} },
    run: async (args) => args,
  });

  const tools = [echo];
  assert.equal(ensurePtcTool(tools, false), tools);
  assert.equal(tools.length, 1);

  ensurePtcTool(tools, true);
  assert.equal(tools.length, 2);
  const ptc = tools.find((item) => item.name === 'ptc');
  assert.ok(ptc);

  const value = (await ptc.run({ program: 'return await tools.echo({ a: 1 });' }, ctx())) as { value: unknown };
  assert.deepEqual(value.value, { a: 1 });

  ensurePtcTool(tools, true);
  assert.equal(tools.length, 2, '重复调用不能注册第二个 ptc');
});

