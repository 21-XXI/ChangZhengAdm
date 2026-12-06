/**
 * n4 结论的验证测试：一次数据变更后，surfaceEntries 与 deriveMessages 的缓存必须同时失效。
 *
 * 被验证的结论（见 test/explain.md §2.1-2.3）：
 * - 唯一失效点是 src/core/session.ts:77-78，两行紧邻的 null 赋值；
 * - messageCache 的唯一数据来源是 surfaceEntries（session.ts:160），依赖单向；
 * - appendCompaction 只经 append（session.ts:170）写缓存，故压缩同样覆盖在内。
 *
 * 观察手段：Session 的 messageCache(:28) / entryCache(:29) 是 TS `private`，
 * 仅编译期约束，运行时是普通字段，可直接读出以判定「是否已失效」。
 * 本测试不修改任何源码，只做断言。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Session } from '../src/core/session.ts';
import { SessionStore } from '../src/core/store.ts';

const root = join(process.cwd(), '.harness', 'test-sessions');
mkdirSync(root, { recursive: true });

function freshStore(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'verify-cache-')));
}

/** 读出两个缓存的运行时值（绕过 private 类型约束）。 */
function caches(session: Session): { entry: unknown; message: unknown } {
  const raw = session as unknown as { entryCache: unknown; messageCache: unknown };
  return { entry: raw.entryCache, message: raw.messageCache };
}

/** 断言两级缓存都已失效（均为 null）。 */
function assertBothInvalid(session: Session, when: string): void {
  const { entry, message } = caches(session);
  assert.equal(entry, null, `${when}：entryCache 应已被置空（session.ts:78）`);
  assert.equal(message, null, `${when}：messageCache 应已被置空（session.ts:77）`);
}

/** 断言两级缓存都已填充且互相派生一致（message ≡ entry.map(e => e.message)）。 */
function assertBothWarmAndConsistent(session: Session, when: string): void {
  const { entry, message } = caches(session);
  assert.ok(Array.isArray(entry), `${when}：entryCache 应已被填充`);
  assert.ok(Array.isArray(message), `${when}：messageCache 应已被填充`);
  assert.deepEqual(
    message,
    (entry as Array<{ message: unknown }>).map((e) => e.message),
    `${when}：messageCache 必须等于 entryCache.map(e => e.message)（依赖边 session.ts:160）`,
  );
}

test('append 后 surfaceEntries 与 deriveMessages 的缓存同时失效并返回新值', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });
  session.append('user/message', { content: '第一条' });

  // 1) 先填充两级缓存：deriveMessages → :160 → surfaceEntries → :154
  const entriesBefore = session.surfaceEntries();
  const messagesBefore = session.deriveMessages();
  assert.equal(entriesBefore.length, 2);
  assert.equal(messagesBefore.length, 2);
  assert.equal(entriesBefore[1].seq, 2);
  assert.equal(messagesBefore[1].content, '第一条');
  assertBothWarmAndConsistent(session, '填充后');
  // 缓存已生效：重复调用返回同一引用（session.ts:108 / :159 命中）
  assert.equal(session.surfaceEntries(), entriesBefore, 'surfaceEntries 应命中 entryCache 并返回本体');
  assert.equal(session.deriveMessages(), messagesBefore, 'deriveMessages 应命中 messageCache 并返回本体');

  // 2) 一次数据变更
  session.append('user/message', { content: '第二条' });

  // 3) 变更之后、再次读投影之前：两级缓存必须都已失效
  assertBothInvalid(session, 'append 之后');

  // 4) 再读投影，两边都必须拿到新值
  const entriesAfter = session.surfaceEntries();
  const messagesAfter = session.deriveMessages();
  assert.equal(entriesAfter.length, 3, 'surfaceEntries 应返回含新条目的数组');
  assert.equal(messagesAfter.length, 3, 'deriveMessages 应返回含新条目的数组');
  assert.equal(entriesAfter[2].seq, 3);
  assert.deepEqual(
    messagesAfter.map((m) => m.content),
    ['sys', '第一条', '第二条'],
  );
  assertBothWarmAndConsistent(session, '重算后');

  // 5) 新旧对象不是同一引用（旧缓存没有被"焊"回来）
  assert.notEqual(entriesAfter, entriesBefore, 'surfaceEntries 不得复用旧数组');
  assert.notEqual(messagesAfter, messagesBefore, 'deriveMessages 不得复用旧数组');
});

test('appendCompaction 经 append 使两级缓存原子失效（压缩路径）', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' }); // seq 1
  session.append('user/message', { content: '很长的历史 1' }); // seq 2
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: { role: 'assistant', content: '回答 1' },
  }); // seq 3
  session.append('user/message', { content: '很长的历史 2' }); // seq 4

  const entriesBefore = session.surfaceEntries();
  const messagesBefore = session.deriveMessages();
  assert.equal(entriesBefore.length, 4);
  assertBothWarmAndConsistent(session, '压缩前填充后');

  // 压缩 seq 2..4 → 一条摘要，挂在 op.startSeq=2
  session.appendCompaction('摘要：历史 1 与 2', 2, 4);

  // 压缩也走 append（session.ts:170），因此同样必须两级一起失效
  assertBothInvalid(session, 'appendCompaction 之后');

  const entriesAfter = session.surfaceEntries();
  const messagesAfter = session.deriveMessages();
  // 期望：seq1 sys + seq2 摘要
  assert.equal(entriesAfter.length, 2, '压缩后可见面应为 system + 摘要');
  assert.equal(entriesAfter[1].seq, 2, '摘要占据被替换区间的起点 seq（session.ts:124）');
  assert.equal(entriesAfter[1].message.role, 'user');
  assert.equal(entriesAfter[1].message.content, '摘要：历史 1 与 2');
  assert.deepEqual(
    messagesAfter.map((m) => m.content),
    ['sys', '摘要：历史 1 与 2'],
    '压缩必须真正生效（若 entryCache 残留旧值会出现"压缩没生效"）',
  );
  assertBothWarmAndConsistent(session, '压缩后重算');
  assert.notEqual(entriesAfter, entriesBefore);
  assert.notEqual(messagesAfter, messagesBefore);
});

test('只读投影不触发失效：无 append 时缓存保持稳定', () => {
  const store = freshStore();
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('user/message', { content: 'x' });

  const entries = session.surfaceEntries();
  const messages = session.deriveMessages();
  // 连续多次只读，缓存不应被清空
  session.surfaceEntries();
  session.deriveMessages();
  assert.equal(session.surfaceEntries(), entries);
  assert.equal(session.deriveMessages(), messages);
  assertBothWarmAndConsistent(session, '只读之后');
});
