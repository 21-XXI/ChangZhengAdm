/**
 * JSONL 会话存储。
 *
 * 格式（每行一个 JSON 对象）：
 *   第 1 行   header: {"kind":"header","version":1,"id":...,"createdAt":...,"cwd":...}
 *   第 2..n 行 事件:   {"type":"user/message","seq":1,"time":...,"data":{...}}
 *
 * 三个必须做对的地方：
 * 1. 只追加：已提交的行绝不重写、绝不重排。
 * 2. 撕裂尾部：进程被杀会留下半行，读取时截断到最后一个换行符（修复前校验字节偏移）。
 * 3. seq 连续：seq 出现空洞视为损坏并报错，宁可拒读也不要静默少一段历史。
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import type { SessionEvent, SessionMeta } from './events.ts';
import { HarnessError } from './ids.ts';
import { redactDeep } from './redact.ts';

interface HeaderLine extends SessionMeta {
  kind: 'header';
}

export interface ReadResult {
  meta: SessionMeta;
  events: SessionEvent[];
  /** 是否修掉了撕裂的尾部 */
  repaired: boolean;
}

/** 索引的最小协议；SQLite 实现是 IndexStore，测试可注入假的 */
export interface SessionIndexLike {
  upsertSession(meta: SessionMeta, opts?: { title?: string; events?: number; lastSeq?: number }): void;
  touchSession(id: string, opts: { events: number; lastSeq: number; title?: string; updatedAt?: string }): void;
  removeSession(id: string): void;
}

export class SessionStore {
  readonly dir: string;
  private segmentBytes: number;
  private index?: SessionIndexLike;

  constructor(dir: string, options: { segmentBytes?: number; index?: SessionIndexLike } = {}) {
    this.dir = dir;
    this.index = options.index;
    this.segmentBytes = Math.max(
      1024,
      options.segmentBytes ?? Number(process.env.HARNESS_SESSION_SEGMENT_BYTES ?? 8 * 1024 * 1024),
    );
    mkdirSync(dir, { recursive: true });
  }

  filePath(sessionId: string): string {
    return join(this.dir, `${sessionId}.jsonl`);
  }

  /** 归档分段（旧的在前）+ 当前活动文件；调用方只看事件，不关心分段 */
  private segmentFiles(sessionId: string): string[] {
    if (!existsSync(this.dir)) return [];
    const prefix = `${sessionId}.seg-`;
    const segments = readdirSync(this.dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.jsonl'))
      .sort()
      .map((name) => join(this.dir, name))
      .filter((path) => existsSync(path));
    const active = this.filePath(sessionId);
    if (existsSync(active)) segments.push(active);
    return segments;
  }

  create(meta: SessionMeta): void {
    const path = this.filePath(meta.id);
    if (existsSync(path)) {
      throw new HarnessError('SESSION_EXISTS', `会话 ${meta.id} 已存在`);
    }
    const header: HeaderLine = { kind: 'header', ...meta };
    writeFileSync(path, JSON.stringify(header) + '\n', 'utf8');
    this.index?.upsertSession(meta);
  }

  append(sessionId: string, events: SessionEvent[], opts: { fsync?: boolean } = {}): void {
    if (events.length === 0) return;
    const path = this.filePath(sessionId);
    // 落盘副本脱敏；内存中的事件保持原样（UI 仍能看到刚发生的事）
    const payload = events.map((e) => JSON.stringify(redactDeep(e))).join('\n') + '\n';

    // 日志轮转：活动文件超阈值时把“事件行”整体改名成归档分段，新活动文件保留 header
    if (existsSync(path)) {
      const raw = readFileSync(path, 'utf8');
      const lineCount = raw.split('\n').filter(Boolean).length;
      const tooBig = statSync(path).size + Buffer.byteLength(payload, 'utf8') > this.segmentBytes;
      if (tooBig && lineCount > 1) {
        const headerLine = raw.slice(0, raw.indexOf('\n') === -1 ? raw.length : raw.indexOf('\n'));
        renameSync(path, join(this.dir, `${sessionId}.seg-${Date.now()}.jsonl`));
        writeFileSync(path, `${headerLine}\n`, 'utf8');
      }
    }

    const fd = openSync(path, 'a');
    try {
      writeSync(fd, payload);
      if (opts.fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const firstUser = events.find((event) => event.type === 'user/message');
    const rawTitle = firstUser?.data?.content;
    const title = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ').trim().slice(0, 40) : undefined;
    this.index?.touchSession(sessionId, {
      events: events.length,
      lastSeq: events[events.length - 1]?.seq ?? 0,
      title: title || undefined,
      updatedAt: new Date().toISOString(),
    });
  }

  read(sessionId: string): ReadResult {
    const files = this.segmentFiles(sessionId);
    if (files.length === 0) {
      throw new HarnessError('SESSION_NOT_FOUND', `找不到会话 ${sessionId}`);
    }
    let repaired = false;
    let meta: SessionMeta | null = null;
    const events: SessionEvent[] = [];

    for (const [fileIndex, path] of files.entries()) {
      const isActive = fileIndex === files.length - 1;
      const buffer = readFileSync(path);
      let complete = buffer;

      // 撕裂尾部只可能发生在活动文件；归档分段撕裂视为损坏
      if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) {
        if (!isActive) {
          throw new HarnessError('SESSION_CORRUPT', `归档分段没有以换行结尾：${path}`);
        }
        const lastNewline = buffer.lastIndexOf(0x0a);
        const cut = lastNewline === -1 ? 0 : lastNewline + 1;
        truncateSync(path, cut);
        complete = buffer.subarray(0, cut);
        repaired = true;
      }

      const lines = complete.toString('utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          throw new HarnessError('SESSION_CORRUPT', `第 ${path} 行不是合法 JSON`);
        }
        const header = parsed as HeaderLine;
        if (header.kind === 'header') {
          if (meta === null) {
            meta = {
              version: header.version,
              id: header.id,
              createdAt: header.createdAt,
              cwd: header.cwd,
              model: header.model,
              workspaceId: header.workspaceId,
              mode: header.mode,
              internal: header.internal,
              parentSessionId: header.parentSessionId,
            } as SessionMeta;
          }
          continue;
        }
        events.push(parsed as SessionEvent);
      }
    }

    if (meta === null) {
      throw new HarnessError('SESSION_CORRUPT', '会话文件为空');
    }

    // seq 连续性检查：空洞 = 损坏
    for (let i = 0; i < events.length; i++) {
      const expected = i + 1;
      if (events[i].seq !== expected) {
        throw new HarnessError(
          'SESSION_CORRUPT',
          `seq 不连续：第 ${i + 1} 条事件 seq=${events[i].seq}，应为 ${expected}`,
        );
      }
    }

    return { meta, events, repaired };
  }

  delete(id: string): boolean {
    const files = this.segmentFiles(id);
    if (files.length === 0) return false;
    for (const file of files) rmSync(file, { force: true });
    this.index?.removeSession(id);
    return true;
  }

  list(): SessionMeta[] {
    const out: SessionMeta[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.jsonl') || name.includes('.seg-')) continue;
      try {
        const raw = readFileSync(join(this.dir, name), 'utf8');
        const firstLine = raw.slice(0, raw.indexOf('\n'));
        const header = JSON.parse(firstLine) as HeaderLine;
        if (header.kind !== 'header') continue;
        out.push({
          version: header.version,
          id: header.id,
          createdAt: header.createdAt,
          cwd: header.cwd,
          model: header.model,
          workspaceId: header.workspaceId,
          mode: header.mode,
          internal: header.internal,
          parentSessionId: header.parentSessionId,
        });
      } catch {
        // 坏文件跳过，不阻塞列表
      }
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }
}
