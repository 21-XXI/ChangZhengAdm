/**
 * repro-cache.mjs —— 复现「只失效 messages 缓存、保留 surfaceEntries 缓存」导致的陈旧读取
 *
 * 目标（src/core/session.ts）：
 *   surfaceEntries()  :107  entryCache 命中 :108 ／ 写 :154 ／ 返回本体 :155
 *   deriveMessages()  :158  messageCache 命中 :159 ／ 写 :160（唯一数据源 = surfaceEntries()）
 *   append()          :77 置 messageCache = null；:78 置 entryCache = null
 *
 * 两条缓存之间只有一条依赖边：messageCache 由 surfaceEntries() 的结果 map 而来。
 * 失效是**分别清空两个字段**，而不是「让 surfaceEntries 的结果变脏 → deriveMessages 自然重算」。
 * 因此一旦出现「entryCache 仍有效、messageCache 被清空」的状态，
 * deriveMessages() 会基于**旧的 entryCache** 重建 messageCache，与按当前事件日志完整重算的结果不一致。
 *
 * 本脚本不 import src/**（避免依赖 tsconfig / 内联类型剥离的具体配置），
 * 而是把 session.ts:107-163 的两个方法与 :77-78 的失效逻辑**逐行等价复制**到下面的 Mirror 类中，
 * 断言顺序：
 *   A. Mirror 与 src/core/session.ts 中的真实实现逐 token 一致（归一化空白后比对子串），
 *      不一致则退出码 2 —— 说明上游改了实现，本复现结论需要重新评估。
 *   B. 构造场景，验证陈旧读取确实发生。
 *
 * 退出码：
 *   0 = 复现成功（确认存在陈旧风险）
 *   1 = 未能复现（逻辑已被修正，或前提不成立）
 *   2 = 无法比对源码（前置条件缺失）
 *
 * 用法：node verify/repro-cache.mjs [--verbose]
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SESSION_TS = resolve(HERE, '..', 'src', 'core', 'session.ts');
const VERBOSE = process.argv.includes('--verbose');

const log = (...args) => console.log(...args);
const fail = (code, ...args) => {
  log(...args);
  process.exit(code);
};

/* ------------------------------------------------------------------ 1. 源码一致性闸门 */

const squash = (text) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, ' ') // 块注释
    .replace(/\/\/[^\n]*/g, ' ')       // 行注释
    .replace(/\s+/g, ' ')
    .trim();

let rawSource;
try {
  rawSource = readFileSync(SESSION_TS, 'utf8');
} catch (err) {
  fail(2, `[不能比对] 读取 ${SESSION_TS} 失败：${err.message}`);
}

// session.ts 中 append() 的两行失效代码（:77-78）
const SOURCE_INVALIDATE = `this.messageCache = null; this.entryCache = null;`;
// session.ts:107-156 surfaceEntries 的消息体（去掉外层方法签名，比对规则体）
const SOURCE_SURFACE_BODY = `
    if (this.entryCache) return this.entryCache;

    const hidden = new Set<number>();
    for (const event of this.eventList) {
      const op = event.surfaceOp;
      if (op && typeof op === 'object' && op.op === 'replace') {
        for (let seq = op.startSeq; seq <= op.endSeq; seq++) hidden.add(seq);
      }
    }

    const slots: Array<{ key: number; message: ChatMessage }> = [];
    const push = (key: number, message: ChatMessage) => slots.push({ key, message });

    for (const event of this.eventList) {
      const op = event.surfaceOp;
      if (op && typeof op === 'object' && op.op === 'replace') {
        push(op.startSeq, { role: 'user', content: event.data.summary });
        continue;
      }
      if (hidden.has(event.seq)) continue;
      switch (event.type) {
        case 'user/message':
          push(event.seq, { role: 'user', content: event.data.content });
          break;
        case 'system/message':
          push(event.seq, { role: 'system', content: event.data.content });
          break;
        case 'assistant/message': {
          const message = event.data.message as ChatMessage;
          if (!message.content && !(message.toolCalls && message.toolCalls.length > 0)) break;
          push(event.seq, message);
          break;
        }
        case 'tool/result':
          push(event.seq, {
            role: 'tool',
            toolCallId: event.data.callId,
            content: event.data.content,
          });
          break;
        default:
          break;
      }
    }

    slots.sort((a, b) => a.key - b.key);
    this.entryCache = slots.map((slot) => ({ seq: slot.key, message: slot.message }));
    return this.entryCache;
`;
const SOURCE_DERIVE_BODY = `
    if (!this.messageCache) {
      this.messageCache = this.surfaceEntries().map((entry) => entry.message);
    }
    return this.messageCache;
`;

const squashedSource = squash(rawSource);
const gates = [
  ['append() 的两行失效（session.ts:77-78）', squash(SOURCE_INVALIDATE)],
  ['surfaceEntries() 主体（session.ts:107-156）', squash(SOURCE_SURFACE_BODY)],
  ['deriveMessages() 主体（session.ts:158-163）', squash(SOURCE_DERIVE_BODY)],
];

for (const [label, needle] of gates) {
  if (!squashedSource.includes(needle)) {
    fail(
      2,
      `[不能比对] src/core/session.ts 已与脚本内置的镜像实现不一致：${label}`,
      '请重新核对 session.ts 的缓存/失效逻辑，再判断本复现结论是否仍然成立。',
    );
  }
}
log('[闸门] 3 处代码与 src/core/session.ts 一致（append 失效 :77-78 / surfaceEntries :107-156 / deriveMessages :158-163）');

/* ------------------------------------------------------------------ 2. 镜像实现 */

/** 与 session.ts 结构等价的极简 Session：只保留事件列表 + 两条缓存 + 失效逻辑。 */
class Mirror {
  eventList = [];
  nextSeq = 1;
  messageCache = null; // session.ts:28
  entryCache = null;   // session.ts:29

  /** session.ts:67-81 append 的等价物（分配 seq + 双缓存置空） */
  append(type, data, surfaceOp = 'append') {
    const event = { type, seq: this.nextSeq++, time: 'ts', data, surfaceOp };
    this.eventList.push(event);
    // ↓↓ 等价于 session.ts:77-78
    this.messageCache = null;
    this.entryCache = null;
    return event;
  }

  /** 等价于 session.ts:169-175 appendCompaction */
  appendCompaction(summary, fromSeq, toSeq) {
    return this.append(
      'compaction',
      { summary, replacedFrom: fromSeq, replacedTo: toSeq },
      { op: 'replace', startSeq: fromSeq, endSeq: toSeq },
    );
  }

  /** 逐行等价于 session.ts:107-156 */
  surfaceEntries() {
    if (this.entryCache) return this.entryCache;

    const hidden = new Set();
    for (const event of this.eventList) {
      const op = event.surfaceOp;
      if (op && typeof op === 'object' && op.op === 'replace') {
        for (let seq = op.startSeq; seq <= op.endSeq; seq++) hidden.add(seq);
      }
    }

    const slots = [];
    const push = (key, message) => slots.push({ key, message });

    for (const event of this.eventList) {
      const op = event.surfaceOp;
      if (op && typeof op === 'object' && op.op === 'replace') {
        push(op.startSeq, { role: 'user', content: event.data.summary });
        continue;
      }
      if (hidden.has(event.seq)) continue;
      switch (event.type) {
        case 'user/message':
          push(event.seq, { role: 'user', content: event.data.content });
          break;
        case 'system/message':
          push(event.seq, { role: 'system', content: event.data.content });
          break;
        case 'assistant/message': {
          const message = event.data.message;
          if (!message.content && !(message.toolCalls && message.toolCalls.length > 0)) break;
          push(event.seq, message);
          break;
        }
        case 'tool/result':
          push(event.seq, {
            role: 'tool',
            toolCallId: event.data.callId,
            content: event.data.content,
          });
          break;
        default:
          break;
      }
    }

    slots.sort((a, b) => a.key - b.key);
    this.entryCache = slots.map((slot) => ({ seq: slot.key, message: slot.message }));
    return this.entryCache;
  }

  /** 逐行等价于 session.ts:158-163 */
  deriveMessages() {
    if (!this.messageCache) {
      this.messageCache = this.surfaceEntries().map((entry) => entry.message);
    }
    return this.messageCache;
  }
}

/**
 * 参照实现：绕过两条缓存，直接从 eventList 完整重算可见消息。
 * 用来回答「deriveMessages 本该返回什么」。
 */
function recomputeFromScratch(events) {
  const probe = new Mirror();
  probe.eventList = events.slice();
  probe.nextSeq = events.length + 1;
  probe.messageCache = null;
  probe.entryCache = null;
  return probe.surfaceEntries().map((entry) => entry.message);
}

/* ------------------------------------------------------------------ 3. 构造场景 */

const session = new Mirror();

// 前置：一段已可见的历史（都会被压缩事件替换）
session.append('system/message', { content: '你是助手' });
session.append('turn/start', { turn: 1 });
session.append('user/message', { content: '读一下 src/core/session.ts' });
session.append('assistant/message', {
  turn: 1,
  step: 1,
  message: { role: 'assistant', content: '好的', toolCalls: [{ id: 'c1', name: 'read', arguments: '{}' }] },
});
session.append('tool/result', { callId: 'c1', name: 'read', content: '<文件内容>', isError: false });
session.append('step/end', { turn: 1, step: 1 });
session.append('turn/end', { turn: 1, reason: { kind: 'complete' } });
session.append('user/message', { content: '再用 grep 查一下 messageCache' });

// 步骤 1：先调 surfaceEntries() 产生缓存（对应 compact.ts:160 的压缩规划）
const warm = session.surfaceEntries();
log(`\n[1] surfaceEntries() 预热：${warm.length} 条，seq = [${warm.map((e) => e.seq).join(', ')}]`);
log(`    entryCache 已写（${session.entryCache === warm ? '返回本体' : '缓存被替换！'}），messageCache = ${session.messageCache === null ? 'null' : '已占用'}`);

// 步骤 2：只让 messages 缓存失效，保留 surfaceEntries 缓存
//   实际路径：压缩结束时 loop.ts:106 `meter.reset()` 之后、loop.ts:108 重新 deriveMessages() 之前，
//   若压缩写路径只清 messageCache（session.ts:77）而漏清 entryCache（session.ts:78），
//   就会构造出这里手工复刻的「半失效」状态。
const entryCacheBefore = session.entryCache;
session.messageCache = null; // ← 唯一的失效动作，entryCache 保持不动
log(`[2] 只清 messageCache：entryCache 仍是同一个数组对象（${session.entryCache === entryCacheBefore}），长度 ${session.entryCache.length}`);

// 步骤 3：此时再追加压缩事件 —— 两条缓存本应同时被 append() 置空，
//   但为了只考察「陈旧 entryCache」这一个变量，这里直接改事件日志 + 只失效 messageCache，
//   等价于「压缩已落地、只有 entryCache 漏失效」。
const fromSeq = 2;
const toSeq = 5;
const compactionEvent = {
  type: 'compaction',
  seq: session.nextSeq++,
  time: 'ts',
  data: { summary: '【摘要】用户要求读 session.ts 并解释缓存', replacedFrom: fromSeq, replacedTo: toSeq },
  surfaceOp: { op: 'replace', startSeq: fromSeq, endSeq: toSeq },
};
session.eventList.push(compactionEvent);
session.messageCache = null;
log(`[3] 追加 compaction(seq=${compactionEvent.seq}) 替换 [${fromSeq}, ${toSeq}]，仅失效 messageCache`);

// 步骤 4：deriveMessages() 命中「messageCache 空 + entryCache 旧」→ 基于旧条目重建
const derived = session.deriveMessages();
log(`\n[4] deriveMessages() 返回 ${derived.length} 条：`);
for (const m of derived) log(`      ${m.role}: ${String(m.content).slice(0, 40)}`);

// 步骤 5：与完整重算对比
const expected = recomputeFromScratch(session.eventList);
log(`\n[5] 按当前事件日志完整重算 ${expected.length} 条：`);
for (const m of expected) log(`      ${m.role}: ${String(m.content).slice(0, 40)}`);

/* ------------------------------------------------------------------ 4. 断言 */

const same = JSON.stringify(derived) === JSON.stringify(expected);
const compactionVisible = derived.some((m) => String(m.content).includes('【摘要】'));
const staleEntryCount = session.entryCache.length;
const freshEntryCount = expected.length;

log('\n---------------------------------------------');
log(`条目数：陈旧 entryCache = ${staleEntryCount}，完整重算 = ${freshEntryCount}`);
log(`deriveMessages 是否包含压缩摘要：${compactionVisible}`);
log(`deriveMessages 是否与完整重算一致：${same}`);

if (VERBOSE) {
  log('\n陈旧结果 = ' + JSON.stringify(derived));
  log('\n正确结果 = ' + JSON.stringify(expected));
}

if (same) {
  fail(
    1,
    '\n[未能复现] 半失效状态下 deriveMessages 与完整重算一致。',
    '可能原因：deriveMessages 已改为不依赖 entryCache（例如直接读 eventList，或反向清空 entryCache），',
    '或 surfaceEntries 已改为在缓存命中前校验日志版本号。请复核 src/core/session.ts:107-163。',
  );
}

if (!compactionVisible) {
  fail(
    1,
    '\n[未能复现] 结果虽然不一致，但陈旧结果里看不到压缩摘要 —— 前提（entryCache 未被重算）不成立。',
  );
}

log('\n[复现成功] 只失效 messageCache 时，deriveMessages() 基于**压缩前**的 entryCache 重建，');
log('           返回的仍是压缩区间内的原始消息，缺压缩摘要（消息数 ' + staleEntryCount + ' vs 应为 ' + freshEntryCount + '）。');
log('           同一时刻直接调 surfaceEntries() 的 compact.ts:160 / server.ts:542 也会拿到同一份旧数组。');
process.exit(0);
