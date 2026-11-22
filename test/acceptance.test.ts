import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AcceptanceRunner, RunnerOutcome } from '../src/plugins/workflow/orchestrator/acceptance.ts';
import { evaluateAcceptance, renderAcceptanceResult, shellArgv } from '../src/plugins/workflow/orchestrator/acceptance.ts';

function fakeRunner(outcome: Partial<RunnerOutcome>): { runner: AcceptanceRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: AcceptanceRunner = {
    async run(argv) {
      calls.push(argv);
      return {
        exitCode: outcome.exitCode ?? 0,
        stdout: outcome.stdout ?? '',
        stderr: outcome.stderr ?? '',
        timedOut: outcome.timedOut ?? false,
      };
    },
  };
  return { runner, calls };
}

const base = { cwd: process.cwd(), signal: new AbortController().signal };

test('cmd 验收：默认期望 exit 0', async () => {
  const { runner, calls } = fakeRunner({ exitCode: 0, stdout: 'ok' });
  const result = await evaluateAcceptance({ kind: 'cmd', cmd: 'pnpm test' }, { ...base, runner });
  assert.equal(result.passed, true);
  assert.equal(result.checks.length, 1);
  // 命令要经 shell 跑，参数原样保留
  assert.ok(calls[0].join(' ').includes('pnpm test'));
});

test('cmd 验收：退出码不符 → 失败，并给出实际值', async () => {
  const { runner } = fakeRunner({ exitCode: 2, stderr: 'TS2322: type error' });
  const result = await evaluateAcceptance({ kind: 'cmd', cmd: 'pnpm test' }, { ...base, runner });
  assert.equal(result.passed, false);
  assert.equal(result.checks[0].ok, false);
  assert.match(result.checks[0].detail ?? '', /实际 2/);
  assert.match(renderAcceptanceResult(result), /✗ 验收失败/);
});

test('contains / notContains / regex 三条断言', async () => {
  const { runner } = fakeRunner({ exitCode: 0, stdout: 'All 12 tests passed\nno warnings' });

  const ok = await evaluateAcceptance(
    { kind: 'cmd', cmd: 'x', expect: { contains: 'tests passed', notContains: 'FAIL', regex: '\\d+ tests' } },
    { ...base, runner },
  );
  assert.equal(ok.passed, true);
  assert.equal(ok.checks.length, 4);

  const bad = await evaluateAcceptance(
    { kind: 'cmd', cmd: 'x', expect: { contains: 'FAIL', notContains: 'passed' } },
    { ...base, runner },
  );
  assert.equal(bad.passed, false);
  assert.equal(bad.checks.filter((check) => !check.ok).length, 2);
});

test('超时：判失败，并单独记一条检查', async () => {
  const { runner } = fakeRunner({ exitCode: null, timedOut: true });
  const result = await evaluateAcceptance({ kind: 'cmd', cmd: 'sleep 999' }, { ...base, runner });
  assert.equal(result.passed, false);
  assert.ok(result.checks.some((check) => check.name === '在超时前结束' && !check.ok));
});

test('输出截断保留尾部：验收脚本要越跑越轻', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
  const { runner } = fakeRunner({ exitCode: 0, stdout: lines.join('\n') });
  const result = await evaluateAcceptance({ kind: 'cmd', cmd: 'x' }, { ...base, runner, maxOutputLines: 5 });
  assert.equal(result.outputLines, 200);
  assert.equal(result.truncated, true);
  assert.match(result.outputTail, /line 200/);
  assert.ok(!result.outputTail.includes('line 1\n'), '不能保留开头，要保留尾部');
});

test('script 验收：按平台拼 argv', async () => {
  const { runner, calls } = fakeRunner({ exitCode: 0 });
  await evaluateAcceptance({ kind: 'script', path: 'verify/a.sh', args: ['--fast'] }, { ...base, runner });
  const argv = calls[0].join(' ');
  assert.match(argv, /verify\/a\.sh/);
  assert.match(argv, /--fast/);
});

test('manual 验收：不自动通过，标记为跳过', async () => {
  const result = await evaluateAcceptance({ kind: 'manual', note: '看一眼 UI 截图' }, { ...base });
  assert.equal(result.skipped, true);
  assert.equal(result.passed, false);
  assert.match(renderAcceptanceResult(result), /需要人工确认/);
});

test('shellArgv 按平台给出正确解释器', () => {
  const argv = shellArgv('echo hi');
  if (process.platform === 'win32') assert.equal(argv[0], 'pwsh');
  else assert.equal(argv[0], 'bash');
  assert.ok(argv.includes('echo hi'));
});

test('摘要渲染不超过约定行数（防止把整屏日志塞回上下文）', async () => {
  const lines = Array.from({ length: 100 }, (_, i) => `out ${i}`);
  const { runner } = fakeRunner({ exitCode: 0, stdout: lines.join('\n') });
  const result = await evaluateAcceptance({ kind: 'cmd', cmd: 'x' }, { ...base, runner, maxOutputLines: 100 });
  const rendered = renderAcceptanceResult(result, 10);
  assert.ok(rendered.split('\n').length <= 14, `摘要太长：\n${rendered}`);
});
