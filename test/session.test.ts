import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessError } from '../src/kernel/ids.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';

const root = join(process.cwd(), '.harness', 'test-sessions');
mkdirSync(root, { recursive: true });

function freshStore(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'run-')));
}

test('deriveMessages 从事件日志投影出模型历史', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });

  session.append('system/message', { content: '你是助手' });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', { content: '读一下 package.json' });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read', arguments: '{"path":"package.json"}' }],
    },
  });
  session.append('tool/call', { callId: 'c1', name: 'read', arguments: '{"path":"package.json"}' });
  session.append('tool/result', { callId: 'c1', name: 'read', content: '{"name":"x"}', isError: false });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'complete' } });
  session.flush(true);

  const messages = session.deriveMessages();
  assert.deepEqual(
    messages.map((m) => m.role),
    ['system', 'user', 'assistant', 'tool'],
  );
  assert.equal(messages[2].toolCalls?.[0].id, 'c1');
  assert.equal(messages[3].toolCallId, 'c1');
  // turn/step 事件不作为消息出现
  assert.equal(messages.length, 4);
});

test('重开会话后投影结果完全一致（回放）', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  session.append('user/message', { content: '你好' });
  session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: '你好呀' } });
  session.flush(true);

  const before = session.deriveMessages();
  const reopened = Session.open(store, session.id);
  assert.deepEqual(reopened.deriveMessages(), before);
  assert.equal(reopened.events.length, session.events.length);
  assert.equal(reopened.meta.id, session.id);
});

test('压缩用 replace 盖住区间，日志本身不删', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' }); // seq 1
  session.append('user/message', { content: '很长的历史 1' }); // seq 2
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: '很长的历史 2' },
  }); // seq 3
  session.append('user/message', { content: '最近一句话' }); // seq 4

  const totalEventsBefore = session.events.length;
  session.appendCompaction('摘要：之前在做一件事', 2, 3);
  session.flush(true);

  const messages = session.deriveMessages();
  assert.deepEqual(
    messages.map((m) => m.content),
    ['sys', '摘要：之前在做一件事', '最近一句话'],
  );
  // 事件没被删，只是被盖住（新增 1 条 compaction 事件）
  assert.equal(session.events.length, totalEventsBefore + 1);
  assert.equal(Session.open(store, session.id).deriveMessages().length, messages.length);
});

test('撕裂尾部：读取时截断半行并保留完整事件', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('user/message', { content: '完整的一行' });
  session.flush(true);

  const path = store.filePath(session.id);
  appendFileSync(path, '{"type":"user/message","seq":99,"time":"2026-');

  const result = store.read(session.id);
  assert.equal(result.repaired, true);
  assert.equal(result.events.length, 1);
  assert.equal(readFileSync(path, 'utf8').endsWith('\n'), true);
});

test('seq 出现空洞视为损坏', () => {
  const store = freshStore();
  const id = 'sess_broken';
  const header = { kind: 'header', version: 1, id, createdAt: new Date().toISOString(), cwd: process.cwd() };
  writeFileSync(
    store.filePath(id),
    [
      JSON.stringify(header),
      JSON.stringify({ type: 'user/message', seq: 1, time: 'x', data: { content: 'a' } }),
      JSON.stringify({ type: 'user/message', seq: 3, time: 'x', data: { content: 'b' } }),
      '',
    ].join('\n'),
    'utf8',
  );

  assert.throws(
    () => store.read(id),
    (err: unknown) => err instanceof HarnessError && err.code === 'SESSION_CORRUPT',
  );
});

