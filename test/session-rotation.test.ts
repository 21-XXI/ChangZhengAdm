import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';

const root = join(process.cwd(), '.harness', 'test-rotation');
mkdirSync(root, { recursive: true });

test('会话日志轮转：超阈值切分段，读取仍连续，删除清掉所有分段', () => {
  const dir = mkdtempSync(join(root, 'r-'));
  const store = new SessionStore(dir, { segmentBytes: 600 });
  const session = Session.create(store, { cwd: dir, model: 'mock' });
  for (let index = 0; index < 12; index++) {
    session.append('user/message', { content: `消息 ${index} ${'x'.repeat(120)}` });
    session.flush();
  }

  const files = readdirSync(dir);
  assert.ok(files.some((name) => name.includes('.seg-')), `应产生归档分段：${files.join(', ')}`);
  assert.ok(files.some((name) => name === `${session.id}.jsonl`), '活动文件应保留');

  const reopened = Session.open(store, session.id);
  assert.equal(reopened.events.length, 12);
  assert.deepEqual(
    reopened.events.map((event) => event.seq),
    Array.from({ length: 12 }, (_, index) => index + 1),
  );
  assert.equal(reopened.events[11].data.content, `消息 11 ${'x'.repeat(120)}`);
  assert.equal(store.list().length, 1, '分段不能把同一个会话列成多个');

  assert.equal(store.delete(session.id), true);
  assert.equal(readdirSync(dir).filter((name) => name.endsWith('.jsonl')).length, 0);
});

test('会话日志：默认阈值下不轮转，仍是单文件', () => {
  const dir = mkdtempSync(join(root, 'r-'));
  const store = new SessionStore(dir);
  const session = Session.create(store, { cwd: dir, model: 'mock' });
  session.append('user/message', { content: 'hi' });
  session.flush();
  assert.ok(!readdirSync(dir).some((name) => name.includes('.seg-')));
  assert.equal(Session.open(store, session.id).events.length, 1);
});
