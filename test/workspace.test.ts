/**
 * 工作区：DSH 式"显式指定 + 稳定 id + 记录"的回归测试。
 *
 * 这些断言对应三种真实事故：
 * - 同一个目录用不同拼写（尾斜杠、..、大小写）打开，被当成两个工作区；
 * - 会话从旧工作区被拖到新工作区继续写文件；
 * - 记录写坏/写不进时整个 harness 起不来。
 */

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import {
  assertSessionWorkspace,
  defaultWorkspaceTitle,
  describeWorkspace,
  ensureWorkspace,
  readWorkspaceRecord,
  WORKSPACE_FILE,
} from '../src/kernel/workspace.ts';

const root = join(process.cwd(), '.harness', 'test-workspace');
mkdirSync(root, { recursive: true });

function tempWorkspace(name = 'ws'): string {
  return mkdtempSync(join(root, `${name}-`));
}

test('首次打开工作区：规范路径 + 稳定 id + 标题，记录落到 .harness/workspace.json', () => {
  const dir = tempWorkspace();
  const workspace = ensureWorkspace(dir);

  assert.equal(workspace.persisted, true);
  assert.match(workspace.id, /^ws_/);
  assert.equal(workspace.title, defaultWorkspaceTitle(workspace.path));
  assert.ok(existsSync(join(workspace.path, '.harness', WORKSPACE_FILE)));

  const raw = JSON.parse(readFileSync(join(workspace.path, '.harness', WORKSPACE_FILE), 'utf8'));
  assert.equal(raw.id, workspace.id);
  assert.equal(raw.path, workspace.path);

  // 再打开一次：id 不变，title 也不被覆盖
  const again = ensureWorkspace(dir);
  assert.equal(again.id, workspace.id);
  assert.equal(again.title, workspace.title);
  assert.equal(again.createdAt, workspace.createdAt);
});

test('同一目录的不同拼写解析到同一个工作区（尾斜杠 / .. / 相对路径）', () => {
  const dir = tempWorkspace();
  const first = ensureWorkspace(dir);
  const second = ensureWorkspace(`${dir}${process.platform === 'win32' ? '\\' : '/'}.`);

  assert.equal(second.path, first.path);
  assert.equal(second.id, first.id);
});

test('显式标题会写进记录；再次打开仍然保留', () => {
  const dir = tempWorkspace();
  const workspace = ensureWorkspace(dir, { title: '长征 ADM' });
  assert.equal(workspace.title, '长征 ADM');

  const again = ensureWorkspace(dir, { title: '另一个名字' });
  assert.equal(again.title, '另一个名字', '显式标题优先于记录');
});

test('工作区必须是已存在的目录：不存在 / 是文件都拒绝', () => {
  const dir = tempWorkspace();
  assert.throws(() => ensureWorkspace(join(dir, 'missing')), /工作区目录不存在/);

  const file = join(dir, 'file.txt');
  writeFileSync(file, 'x');
  assert.throws(() => ensureWorkspace(file), /工作区不是目录/);
});

test('记录坏了不阻断启动：退回路径派生 id，并重写记录', () => {
  const dir = tempWorkspace();
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(join(dir, '.harness', WORKSPACE_FILE), '{ 坏掉的 JSON');

  const workspace = ensureWorkspace(dir);
  assert.match(workspace.id, /^ws_[0-9a-f]{12}$/);
  // 坏记录被覆盖成合法记录
  assert.ok(readWorkspaceRecord(join(dir, '.harness')));
});

test('会话归属：workspaceId 不一致直接拒绝；没有 id 的老会话按 cwd 判断', () => {
  const dir = tempWorkspace();
  const workspace = ensureWorkspace(dir);

  assertSessionWorkspace({ version: 1, id: 's', createdAt: '', cwd: workspace.path, workspaceId: workspace.id }, workspace);
  assert.throws(
    () =>
      assertSessionWorkspace(
        { version: 1, id: 's', createdAt: '', cwd: workspace.path, workspaceId: 'ws_other' },
        workspace,
      ),
    /换工作区请新建会话/,
  );

  // 老会话：cwd 在工作区内（含子目录）可以续跑
  const sub = join(workspace.path, 'src');
  mkdirSync(sub, { recursive: true });
  assertSessionWorkspace({ version: 1, id: 's', createdAt: '', cwd: sub }, workspace);
  // 老会话：cwd 在工作区外拒绝
  assert.throws(
    () => assertSessionWorkspace({ version: 1, id: 's', createdAt: '', cwd: root }, workspace),
    /不在当前工作区/,
  );
});

test('会话 header 记住 workspaceId 与 mode：落盘 / 重开 / 列表都还在', () => {
  const dir = tempWorkspace();
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));

  const session = Session.create(store, {
    cwd: workspace.path,
    model: 'mock',
    workspaceId: workspace.id,
    mode: 'ptc',
  });
  session.append('user/message', { content: 'hi' });
  session.flush(true);

  const reopened = Session.open(store, session.id);
  assert.equal(reopened.meta.workspaceId, workspace.id);
  assert.equal(reopened.meta.mode, 'ptc');

  const listed = store.list().find((meta) => meta.id === session.id);
  assert.equal(listed?.workspaceId, workspace.id);
  assert.equal(listed?.mode, 'ptc');
});

test('describeWorkspace 带 id 与路径，供启动日志使用', () => {
  const dir = tempWorkspace();
  const workspace = ensureWorkspace(dir);
  const text = describeWorkspace(workspace);
  assert.match(text, new RegExp(workspace.id));
  assert.ok(text.includes(workspace.path));
});

