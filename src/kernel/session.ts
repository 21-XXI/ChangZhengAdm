/**
 * Session：会话事件的内存视图 + 落盘句柄 + 模型历史投影。
 *
 * 关键点：这里没有"消息列表"这个状态。消息每次由 deriveMessages() 从事件日志投影出来，
 * 因此 resume / fork / 审计 / 压缩 全部建立在同一份真相上。
 */

import type { ChatMessage, ModeId, SessionEvent, SessionMeta, SurfaceOp } from './events.ts';
import { SESSION_FORMAT_VERSION } from './events.ts';
import { newId, nowIso } from './ids.ts';
import { SessionStore } from './store.ts';

export interface CreateSessionOptions {
  id?: string;
  cwd: string;
  model?: string;
  /** 工作区记录 id：续跑时据此拒绝跨工作区继续写 */
  workspaceId?: string;
  /** 工作模式 id：字符串由模式插件注册 */
  mode?: ModeId;
  /** 编排器派生的节点会话：侧栏不展示，但仍可审计 */
  internal?: boolean;
  parentSessionId?: string;
}

export class Session {
  readonly id: string;
  readonly meta: SessionMeta;

  private store: SessionStore;
  private eventList: SessionEvent[] = [];
  private nextSeq = 1;
  private pending: SessionEvent[] = [];
  private listeners = new Set<(event: SessionEvent) => void>();
  private messageCache: ChatMessage[] | null = null;
  private entryCache: Array<{ seq: number; message: ChatMessage }> | null = null;

  private constructor(store: SessionStore, meta: SessionMeta, events: SessionEvent[]) {
    this.store = store;
    this.meta = meta;
    this.id = meta.id;
    for (const event of events) {
      this.eventList.push(event);
      this.nextSeq = Math.max(this.nextSeq, event.seq + 1);
    }
  }

  static create(store: SessionStore, opts: CreateSessionOptions): Session {
    const meta: SessionMeta = {
      version: SESSION_FORMAT_VERSION,
      id: opts.id ?? newId('sess'),
      createdAt: nowIso(),
      cwd: opts.cwd,
      model: opts.model,
      workspaceId: opts.workspaceId,
      mode: opts.mode,
      internal: opts.internal,
      parentSessionId: opts.parentSessionId,
    };
    store.create(meta);
    return new Session(store, meta, []);
  }

  static open(store: SessionStore, sessionId: string): Session {
    const { meta, events } = store.read(sessionId);
    return new Session(store, meta, events);
  }

  get events(): readonly SessionEvent[] {
    return this.eventList;
  }

  get lastSeq(): number {
    return this.nextSeq - 1;
  }

  /** 追加一个事件：分配 seq、通知订阅者、进入待落盘缓冲。 */
  append<T>(type: string, data: T, surfaceOp: SurfaceOp = 'append'): SessionEvent<T> {
    const event: SessionEvent<T> = {
      type,
      seq: this.nextSeq++,
      time: nowIso(),
      data,
      surfaceOp,
    };
    this.eventList.push(event);
    this.pending.push(event);
    this.messageCache = null;
    this.entryCache = null;
    for (const listener of this.listeners) listener(event);
    return event;
  }

  /** 把缓冲写进 JSONL。turn 边界传 fsync=true。 */
  flush(fsync = false): void {
    if (this.pending.length === 0) return;
    this.store.append(this.id, this.pending, { fsync });
    this.pending = [];
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 可见面条目：消息 + 它来自哪个 seq。
   * 压缩需要按 seq 划区间，所以投影必须把"位置"一并交出来，不能只给消息数组。
   *
   * 规则：
   * - surfaceOp.replace 覆盖的区间从可见面移除，但事件仍在日志里。
   * - 压缩事件本身投影成**一条摘要消息**，占据被替换区间的起点位置。
   * - tool/call 不单独成消息：assistant 消息自带 toolCalls。
   * - 空 assistant 消息跳过。
   */
  surfaceEntries(): Array<{ seq: number; message: ChatMessage }> {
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
  }

  deriveMessages(): ChatMessage[] {
    if (!this.messageCache) {
      this.messageCache = this.surfaceEntries().map((entry) => entry.message);
    }
    return this.messageCache;
  }

  /**
   * 压缩：把 [fromSeq, toSeq] 这段从模型可见面里换成一条摘要。
   * 只追加一个事件，不改也不删既有事件 —— 回放结果因此是确定的。
   */
  appendCompaction(summary: string, fromSeq: number, toSeq: number): void {
    this.append(
      'compaction',
      { summary, replacedFrom: fromSeq, replacedTo: toSeq },
      { op: 'replace', startSeq: fromSeq, endSeq: toSeq },
    );
  }
}
