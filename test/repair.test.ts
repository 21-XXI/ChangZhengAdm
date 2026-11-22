import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { repairSession } from '../src/kernel/repair.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';

const root = join(process.cwd(), '.harness', 'test-sessions');
mkdirSync(root, { recursive: true });

function freshStore(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'repair-')));
}

test('崩溃恢复：补未配对工具结果、闭合 step 与 turn，且幂等', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', { content: '读一下 a.txt' });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' }],
    },
  });
  session.append('tool/call', { callId: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' });
  session.flush(true); // 模拟进程被杀：没有 tool/result、step/end、turn/end

  const reopened = Session.open(store, session.id);
  const report = repairSession(reopened);

  assert.equal(report.repaired, true);
  assert.deepEqual(
    report.actions.map((action) => action.kind),
    ['tool-result', 'step-end', 'turn-end'],
  );

  const lastResult = [...reopened.events].reverse().find((event) => event.type === 'tool/result');
  assert.ok(lastResult);
  assert.match(lastResult.data.content, /TOOL_OUTCOME_UNKNOWN/);
  assert.equal(lastResult.data.callId, 'call_1');

  const turnEnd = reopened.events.find((event) => event.type === 'turn/end');
  assert.deepEqual(turnEnd?.data.reason, { kind: 'aborted', reason: 'recovered' });

  // 可见面里的 tool 调用现在有配对了
  const messages = reopened.deriveMessages();
  assert.equal(messages[messages.length - 1].role, 'tool');
  assert.equal(messages[messages.length - 1].toolCallId, 'call_1');

  // 幂等：再修一次什么也不做
  assert.equal(repairSession(reopened).repaired, false);

  // 回放一致
  assert.deepEqual(Session.open(store, session.id).deriveMessages(), messages);
});

test('健康的会话不做任何修改', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  session.append('turn/start', { turn: 1 });
  session.append('user/message', { content: '你好' });
  session.append('step/start', { turn: 1, step: 1 });
  session.append('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: '你好呀' } });
  session.append('step/end', { turn: 1, step: 1 });
  session.append('turn/end', { turn: 1, reason: { kind: 'complete' } });
  session.flush(true);

  const reopened = Session.open(store, session.id);
  const before = reopened.events.length;
  const report = repairSession(reopened);
  assert.equal(report.repaired, false);
  assert.equal(reopened.events.length, before);
});

