import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExternalConsole } from '../src/plugins/agent-router/console.ts';

function waitFor(check: () => boolean, label = 'state', timeoutMs = 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (check()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`等待超时：${label}`));
      setTimeout(tick, 10);
    };
    tick();
  });
}

function router(script: { text?: string[]; hang?: boolean }) {
  return {
    run: async (options: any) => {
      const aborted = new Promise((_resolve, reject) => {
        if (options.signal.aborted) reject(new Error('aborted'));
        else options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      aborted.catch(() => {});
      await options.approveNetwork?.();
      for (const delta of script.text ?? []) {
        options.onText?.(delta);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      if (script.hang) await aborted;
      return { text: (script.text ?? []).join(''), exitCode: 0, durationMs: 1 };
    },
  };
}

test('外部控制台：流式输出、完成状态、订阅快照', async () => {
  const console = new ExternalConsole({ routerFor: () => router({ text: ['he', 'llo'] }) as never });
  const run = console.start({ backend: 'fake', prompt: 'do it', allowNetwork: true });
  assert.equal(run.status, 'running');
  const events: string[] = [];
  const unsubscribe = console.subscribe(run.id, (event) => {
    if (event.type === 'text' && event.text) events.push(event.text);
  });
  await waitFor(() => console.snapshot(run.id)?.status === 'done');
  unsubscribe();
  const snapshot = console.snapshot(run.id)!;
  assert.equal(snapshot.text, 'hello');
  assert.equal(snapshot.exitCode, 0);
  assert.deepEqual(events, ['he', 'llo']);
});

test('外部控制台：交互式 stdin 写入/关闭与 ANSI 清洗', async () => {
  let writes: string[] = [];
  let closed = false;
  const child = {
    stdin: {
      write: (text: string) => { writes.push(text); },
      end: () => { closed = true; },
    },
    once: () => {},
  };
  const fake = {
    run: async (options: any) => {
      options.onProcess?.(child);
      options.onText?.('\u001b[31mred\u001b[0m');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { text: 'red', exitCode: 0, durationMs: 1 };
    },
  };
  const console = new ExternalConsole({ routerFor: () => fake as never });
  const run = console.start({ backend: 'fake', prompt: 'x', allowNetwork: true, interactive: true });
  assert.equal(run.interactive, true);
  console.subscribe(run.id, () => {});
  console.input(run.id, 'hello');
  assert.deepEqual(writes, ['hello\n']);
  console.closeInput(run.id);
  assert.equal(closed, true);
  await waitFor(() => console.snapshot(run.id)?.status === 'done');
  assert.equal(console.snapshot(run.id)?.text, 'red', 'ANSI 应被清洗');
  assert.throws(() => console.input(run.id, 'x'), /stdin 已关闭|没有开启/);
});

test('外部控制台：未授权联网、并发上限、停止', async () => {
  const console = new ExternalConsole({ routerFor: () => router({ hang: true }) as never, maxConcurrent: 1 });
  const denied = console.start({ backend: 'fake', prompt: 'x', allowNetwork: false });
  await waitFor(() => console.snapshot(denied.id)?.status === 'error', 'denied');
  assert.match(console.snapshot(denied.id)!.error ?? '', /需要联网/);

  const first = console.start({ backend: 'fake', prompt: 'x', allowNetwork: true });
  assert.equal(console.snapshot(first.id)?.status, 'running');
  assert.throws(() => console.start({ backend: 'fake', prompt: 'y', allowNetwork: true }), /并发已满/);
  assert.equal(console.stop(first.id), true);
  await waitFor(() => console.snapshot(first.id)?.status === 'stopped', 'stopped');
  assert.equal(console.stop(first.id), false);
});
