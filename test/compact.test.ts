import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compactSession, planCompaction } from '../src/kernel/compact.ts';
import type { ChatMessage, LlmAdapter } from '../src/kernel/events.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';

const root = join(process.cwd(), '.harness', 'test-sessions');
mkdirSync(root, { recursive: true });

function freshStore(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'compact-')));
}

function entries(messages: Array<{ seq: number; role: ChatMessage['role']; content?: string; toolCallId?: string }>) {
  return messages.map((m) => ({
    seq: m.seq,
    message: {
      role: m.role,
      content: m.content ?? '',
      ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    } as ChatMessage,
  }));
}

const summaryAdapter: LlmAdapter = {
  id: 'summary-mock',
  async *stream() {
    yield { kind: 'text', delta: '摘要：用户在建 mini-harness，已确认事件日志是唯一真相。' };
    yield { kind: 'usage', input: 30, output: 12 };
    yield { kind: 'finish', reason: 'stop' };
  },
};

test('planCompaction：保留尾部、跳过 system、不切在工具配对中间', () => {
  const list = entries([
    { seq: 1, role: 'system', content: 'sys' },
    { seq: 2, role: 'user', content: '一'.repeat(200) },
    { seq: 3, role: 'assistant', content: '二'.repeat(200) },
    { seq: 4, role: 'user', content: '三'.repeat(200) },
    { seq: 5, role: 'assistant', content: '四'.repeat(200) },
    { seq: 6, role: 'user', content: '五'.repeat(200) },
    { seq: 7, role: 'assistant', content: '六'.repeat(200) },
  ]);

  const plan = planCompaction(list, 0.2);
  assert.ok(plan, '应给出压缩区间');
  assert.ok(plan.fromSeq >= 2, 'system 不能被压');
  assert.ok(plan.boundary > 1);
  assert.notEqual(list[plan.boundary].message.role, 'tool');

  // 太短的历史不压
  assert.equal(planCompaction(list.slice(0, 3), 0.2), null);
});

test('planCompaction：保留区以 tool 开头时整体前移，绝不留孤儿 tool 消息', () => {
  const long = (ch: string) => ch.repeat(300);
  const list: Array<{ seq: number; message: ChatMessage }> = [
    { seq: 1, message: { role: 'system', content: 'sys' } },
    { seq: 2, message: { role: 'user', content: long('一') } },
    { seq: 3, message: { role: 'assistant', content: long('二') } },
    { seq: 4, message: { role: 'user', content: long('三') } },
    { seq: 5, message: { role: 'assistant', content: long('四') } },
    {
      seq: 6,
      message: {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call_1', name: 'read', arguments: '{"path":"a.txt"}' }],
      },
    },
    { seq: 7, message: { role: 'tool', content: '工具结果', toolCallId: 'call_1' } },
  ];

  for (const ratio of [0.01, 0.05, 0.2, 0.5, 0.8]) {
    const plan = planCompaction(list, ratio);
    if (!plan) continue;
    const kept = list[plan.boundary];
    assert.notEqual(kept.message.role, 'tool', `ratio=${ratio} 时切出了孤儿 tool（保住助理调用了吗）`);
    assert.ok(plan.boundary < list.length, '必须留下非空的尾巴');
    // 若保留了 tool 结果，它的 assistant 调用必须也在保留区里
    if (kept.message.role === 'tool') {
      const callId = kept.message.toolCallId;
      const prev = list[plan.boundary - 1];
      assert.ok(prev?.message.toolCalls?.some((call) => call.id === callId), 'tool 结果的调用方被切走了');
    }
  }
});

test('压缩后：可见面变短、摘要占原位、可回放', async () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  for (let i = 1; i <= 6; i++) {
    session.append('turn/start', { turn: i });
    session.append('user/message', { content: `第 ${i} 轮问题：`.padEnd(20, '问') + '一'.repeat(120) });
    session.append('step/start', { turn: i, step: 1 });
    session.append('assistant/message', {
      turn: i,
      step: 1,
      message: { role: 'assistant', content: `第 ${i} 轮回答：`.padEnd(20, '答') + '二'.repeat(120) },
    });
    session.append('step/end', { turn: i, step: 1 });
    session.append('turn/end', { turn: i, reason: { kind: 'complete' } });
  }
  session.flush(true);

  const before = session.deriveMessages().length;
  const result = await compactSession({
    session,
    llm: summaryAdapter,
    model: 'mock',
    retainRatio: 0.25,
    signal: new AbortController().signal,
  });

  assert.equal(result.compacted, true);
  const after = session.deriveMessages();
  assert.ok(after.length < before, '压缩后可见面应变短');
  assert.equal(after[0].role, 'system');
  assert.equal(after[1].role, 'user');
  assert.match(after[1].content, /^摘要：/);

  // 日志里既有原事件，也有 compaction 事件
  const compactions = session.events.filter((event) => event.type === 'compaction');
  assert.equal(compactions.length, 1);
  assert.ok(session.events.length > after.length);

  // 回放一致
  const reopened = Session.open(store, session.id);
  assert.deepEqual(reopened.deriveMessages(), after);
});

