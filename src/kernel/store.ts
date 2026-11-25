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
  rmSync,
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

export class SessionStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  filePath(sessionId: string): string {
    return join(this.dir, `${sessionId}.jsonl`);
  }

  create(meta: SessionMeta): void {
    const path = this.filePath(meta.id);
    if (existsSync(path)) {
      throw new HarnessError('SESSION_EXISTS', `会话 ${meta.id} 已存在`);
    }
    const header: HeaderLine = { kind: 'header', ...meta };
    writeFileSync(path, JSON.stringify(header) + '\n', 'utf8');
  }

  append(sessionId: string, events: SessionEvent[], opts: { fsync?: boolean } = {}): void {
    if (events.length === 0) return;
    const path = this.filePath(sessionId);
    // 落盘副本脱敏；内存中的事件保持原样（UI 仍能看到刚发生的事）
    const payload = events.map((e) => JSON.stringify(redactDeep(e))).join('\n') + '\n';
    const fd = openSync(path, 'a');
    try {
      writeSync(fd, payload);
      if (opts.fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  read(sessionId: string): ReadResult {
    const path = this.filePath(sessionId);
    if (!existsSync(path)) {
      throw new HarnessError('SESSION_NOT_FOUND', `找不到会话 ${sessionId}`);
    }
    const buffer = readFileSync(path);
    let repaired = false;
    let complete = buffer;

    // 撕裂尾部：没有以换行结尾，说明最后一行没写完
    if (buffer.length > 0 && buffer[buffer.length - 1] !== 0x0a) {
      const lastNewline = buffer.lastIndexOf(0x0a);
      const cut = lastNewline === -1 ? 0 : lastNewline + 1;
      truncateSync(path, cut);
      complete = buffer.subarray(0, cut);
      repaired = true;
    }

    const lines = complete.toString('utf8').split('\n');
    let meta: SessionMeta | null = null;
    const events: SessionEvent[] = [];
    let lineNo = 0;

    for (const line of lines) {
      lineNo++;
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new HarnessError('SESSION_CORRUPT', `第 ${lineNo} 行不是合法 JSON`);
      }
      if (meta === null) {
        const header = parsed as HeaderLine;
        if (header.kind !== 'header') {
          throw new HarnessError('SESSION_CORRUPT', '首行不是 header');
        }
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
        };
        continue;
      }
      events.push(parsed as SessionEvent);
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
    const file = join(this.dir, `${id}.jsonl`);
    if (!existsSync(file)) return false;
    rmSync(file, { force: true });
    return true;
  }

  list(): SessionMeta[] {
    const out: SessionMeta[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.jsonl')) continue;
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
