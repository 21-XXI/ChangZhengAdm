/**
 * 写前快照：文件工具落盘之前，把旧内容存到工作区快照目录，供回滚/对比。
 *
 * 纪律：
 * - 只记录工作区内的路径；
 * - 先快照成功再改文件，快照失败就拒绝写入（不允许“改了但没法回滚”）；
 * - 快照目录在 `.harness/snapshots/`，不参与 scope 校验之外的写逻辑。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HarnessError } from './ids.ts';

export interface SnapshotRecord {
  id: string;
  sessionId: string;
  /** 相对工作区的路径 */
  path: string;
  existed: boolean;
  createdAt: string;
}

function hash8(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 8);
}

export class SnapshotStore {
  readonly root: string;
  readonly workspace: string;

  constructor(options: { workspace: string; root?: string }) {
    this.workspace = resolve(options.workspace);
    this.root = resolve(options.root ?? join(this.workspace, '.harness', 'snapshots'));
  }

  capture(sessionId: string, absolutePath: string, previous: string | null): SnapshotRecord {
    const path = this.relativePath(absolutePath);
    const id = `snap_${Date.now().toString(36)}_${hash8(`${path}|${previous ?? ''}|${Math.random()}`)}`;
    const record: SnapshotRecord = {
      id,
      sessionId,
      path,
      existed: previous !== null,
      createdAt: new Date().toISOString(),
    };
    const dir = join(this.root, sessionId);
    mkdirSync(dir, { recursive: true });
    if (previous !== null) writeFileSync(join(dir, `${id}.before`), previous, 'utf8');
    writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    return record;
  }

  list(sessionId: string): SnapshotRecord[] {
    const dir = join(this.root, sessionId);
    if (!existsSync(dir)) return [];
    const records: SnapshotRecord[] = [];
    for (const file of readSorted(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as SnapshotRecord;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.path === 'string') records.push(parsed);
      } catch {
        // 坏快照跳过，不阻塞列表
      }
    }
    return records.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** 恢复某次快照；文件原本不存在则删除它 */
  restore(id: string): { record: SnapshotRecord; path: string } {
    const found = this.find(id);
    if (!found) throw new HarnessError('SNAPSHOT_NOT_FOUND', `找不到快照：${id}`);
    const target = resolve(this.workspace, found.record.path);
    this.assertInside(target);
    if (found.record.existed) {
      const before = join(this.root, found.record.sessionId, `${id}.before`);
      if (!existsSync(before)) throw new HarnessError('SNAPSHOT_CORRUPT', `快照内容缺失：${id}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(before, 'utf8'), 'utf8');
    } else {
      rmSync(target, { force: true });
    }
    return { record: found.record, path: target };
  }

  get(id: string): SnapshotRecord | null {
    return this.find(id)?.record ?? null;
  }

  /** 快照前的旧内容；原本不存在返回 null */
  before(id: string): string | null {    const found = this.find(id);
    if (!found) throw new HarnessError('SNAPSHOT_NOT_FOUND', `找不到快照：${id}`);
    if (!found.record.existed) return null;
    const before = join(this.root, found.record.sessionId, `${id}.before`);
    if (!existsSync(before)) throw new HarnessError('SNAPSHOT_CORRUPT', `快照内容缺失：${id}`);
    return readFileSync(before, 'utf8');
  }

  /** 当前内容；文件不存在返回 null（供后续 diff UI 使用） */
  current(id: string): string | null {
    const found = this.find(id);
    if (!found) throw new HarnessError('SNAPSHOT_NOT_FOUND', `找不到快照：${id}`);
    const target = resolve(this.workspace, found.record.path);
    this.assertInside(target);
    return existsSync(target) ? readFileSync(target, 'utf8') : null;
  }

  private find(id: string): { record: SnapshotRecord; dir: string } | null {
    if (!existsSync(this.root)) return null;
    for (const sessionId of readSorted(this.root)) {
      const recordFile = join(this.root, sessionId, `${id}.json`);
      if (!existsSync(recordFile)) continue;
      try {
        return { record: JSON.parse(readFileSync(recordFile, 'utf8')) as SnapshotRecord, dir: join(this.root, sessionId) };
      } catch {
        return null;
      }
    }
    return null;
  }

  private relativePath(absolutePath: string): string {
    const target = resolve(absolutePath);
    this.assertInside(target);
    return relative(this.workspace, target).split('\\').join('/');
  }

  private assertInside(target: string): void {
    const rel = relative(this.workspace, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new HarnessError('SNAPSHOT_OUTSIDE_WORKSPACE', `快照路径越界：${target}`);
    }
  }
}

function readSorted(dir: string): string[] {
  return readdirSync(dir).sort();
}
