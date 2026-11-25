/**
 * 工作区文件锁：跨进程/跨会话的粗粒度写锁。
 *
 * 目标不是替代 git，而是避免两个会话（或并行的图节点）同时改同一工作区时互相覆盖。
 * 用 O_EXCL 创建锁文件；陈旧锁（pid 已死或超过 staleMs）会被接管。
 * 锁只在文件工具写路径上持有，shell 不在锁内（shell 的写无法可靠追踪）。
 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from './ids.ts';

export interface WorkspaceLockOptions {
  /** 锁文件目录，默认 <workspace>/.harness/locks */
  dir: string;
  now?: () => number;
}

export interface AcquireOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
  sessionId?: string;
}

interface LockRecord {
  token: string;
  pid: number;
  ts: number;
  key: string;
  sessionId?: string;
}

function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但没权限
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class WorkspaceLock {
  readonly dir: string;
  private readonly now: () => number;

  constructor(options: WorkspaceLockOptions) {
    this.dir = options.dir;
    this.now = options.now ?? (() => Date.now());
  }

  private fileFor(key: string): string {
    return join(this.dir, `${hashKey(key)}.lock`);
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<() => void> {
    const timeoutMs = options.timeoutMs ?? 10_000;
    const staleMs = options.staleMs ?? 60_000;
    const pollMs = Math.max(10, options.pollMs ?? 40);
    const token = randomUUID();
    const file = this.fileFor(key);
    const record: LockRecord = { token, pid: process.pid, ts: this.now(), key, sessionId: options.sessionId };
    mkdirSync(this.dir, { recursive: true });
    const deadline = this.now() + timeoutMs;

    while (true) {
      try {
        writeFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', flag: 'wx' });
        return () => this.release(file, token);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }

      if (this.isStale(file, staleMs)) {
        try {
          rmSync(file, { force: true });
        } catch {
          // 别人刚释放/接管，继续重试
        }
        continue;
      }
      if (this.now() >= deadline) {
        throw new HarnessError('WORKSPACE_LOCK_TIMEOUT', `工作区写锁等待超时：${key}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  private isStale(file: string, staleMs: number): boolean {
    try {
      if (!existsSync(file)) return false;
      const raw = readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LockRecord>;
      if (typeof parsed.pid !== 'number' || typeof parsed.ts !== 'number') return true;
      if (this.now() - parsed.ts > staleMs) return true;
      return !alive(parsed.pid);
    } catch {
      return true;
    }
  }

  private release(file: string, token: string): void {
    try {
      const raw = readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LockRecord>;
      if (parsed.token !== token) return; // 锁已被接管，不能误删别人的
    } catch {
      return;
    }
    rmSync(file, { force: true });
  }
}
