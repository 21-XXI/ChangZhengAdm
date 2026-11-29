import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PtyManager } from '../src/plugins/external-console/pty-manager.ts';
import type { PtyProcess } from '../src/plugins/external-console/pty-manager.ts';
import type { BackendConfig } from '../src/plugins/agent-router/adapter.ts';

const backend: BackendConfig = {
  command: 'fake-cli',
  args: ['--cd', '{cwd}', '--sandbox', '{sandbox}', '{prompt}'],
  network: 'host',
};

function fakePty() {
  let onData: ((data: string) => void) | null = null;
  let onExit: ((event: { exitCode: number }) => void) | null = null;
  const writes: string[] = [];
  const sizes: Array<{ cols: number; rows: number }> = [];
  let killed = false;
  let spawnArgs: { file: string; args: string[]; options: any } | null = null;
  const process: PtyProcess = {
    onData: (listener) => { onData = listener; },
    onExit: (listener) => { onExit = listener; },
    write: (data) => { writes.push(data); },
    resize: (cols, rows) => { sizes.push({ cols, rows }); },
    kill: () => { killed = true; },
  };
  return {
    process,
    writes,
    sizes,
    get killed() { return killed; },
    get spawnArgs() { return spawnArgs; },
    setSpawnArgs(value: { file: string; args: string[]; options: any }) { spawnArgs = value; },
    data: (text: string) => onData?.(text),
    exit: (code: number) => onExit?.({ exitCode: code }),
  };
}

test('PTY：npm shim 解析为绝对路径并走 ps1，避免 CreateProcess error 2', () => {
  const dir = mkdtempSync(join(process.cwd(), '.harness', 'pty-space-'));
  const spaced = join(dir, 'with space');
  mkdirSync(spaced, { recursive: true });
  const ps1 = join(spaced, 'doubao.ps1');
  writeFileSync(ps1, 'param([string]$Prompt) $Prompt\r\n', 'utf8');
  let spawned: { file: string; args: string[] } | undefined;
  const fake = fakePty();
  const manager = new PtyManager({
    cwd: dir,
    resolveBackend: () => ({ ...backend, command: ps1, network: undefined }),
    spawnPty: (file, args) => { spawned = { file, args }; return fake.process; },
  });
  manager.start({ backend: 'fake', prompt: 'x', confirm: true });
  const captured = spawned as { file: string; args: string[] };
  if (process.platform === 'win32') {
    assert.equal(captured.file, 'powershell.exe');
    assert.ok(captured.args[captured.args.length - 1].includes(ps1));
  } else {
    assert.equal(captured.file, ps1);
  }
});

test('PTY：逐次确认、联网授权、spawn 参数与输出清洗', () => {
  const fake = fakePty();
  const manager = new PtyManager({
    cwd: process.cwd(),
    resolveBackend: (id) => (id === 'fake' ? backend : null),
    spawnPty: (file, args, options) => {
      fake.setSpawnArgs({ file, args, options });
      return fake.process;
    },
  });
  assert.throws(() => manager.start({ backend: 'fake', prompt: 'x' }), /逐次确认/);
  assert.throws(() => manager.start({ backend: 'fake', prompt: 'x', confirm: true }), /需要联网/);

  const run = manager.start({ backend: 'fake', prompt: '修复', confirm: true, allowNetwork: true });
  assert.equal(run.status, 'running');
  assert.equal(fake.spawnArgs?.file, 'fake-cli');
  assert.deepEqual(fake.spawnArgs?.args, ['--cd', process.cwd(), '--sandbox', 'read-only', '修复']);
  assert.equal(fake.spawnArgs?.options.name, 'xterm-256color');

  manager.input(run.id, 'yes\n');
  assert.deepEqual(fake.writes, ['yes\n']);
  manager.resize(run.id, 100, 40);
  assert.deepEqual(fake.sizes, [{ cols: 100, rows: 40 }]);

  fake.data('\u001b[32mhello\u001b[0m\n');
  assert.equal(manager.snapshot(run.id)?.text, 'hello\n');
  assert.match(manager.snapshot(run.id)?.output ?? '', /\u001b\[32m/, '原始 ANSI 应保留给 xterm');
  fake.exit(0);
  assert.equal(manager.snapshot(run.id)?.status, 'exited');
  assert.equal(manager.stop(run.id), false);
});

test('PTY：非零退出、停止、快照/订阅', () => {
  const fake = fakePty();
  const manager = new PtyManager({
    cwd: process.cwd(),
    resolveBackend: () => ({ ...backend, network: undefined }),
    spawnPty: () => fake.process,
  });
  const run = manager.start({ backend: 'fake', prompt: 'x', confirm: true });
  const events: string[] = [];
  const unsubscribe = manager.subscribe(run.id, (event) => events.push(event.type));
  fake.data('a');
  assert.equal(manager.stop(run.id), true);
  assert.equal(fake.killed, true);
  assert.equal(manager.snapshot(run.id)?.status, 'exited');
  fake.exit(2);
  assert.equal(manager.snapshot(run.id)?.status, 'error');
  unsubscribe();
  assert.deepEqual(events, ['snapshot', 'data', 'status', 'status', 'snapshot']);
});
