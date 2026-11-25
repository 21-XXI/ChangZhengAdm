/**
 * Lesson 存储：append-only JSONL + 哈希链 + 逐条 fsync。
 *
 * Lesson 是可修订的：同一 (kind, signature, text) 再次出现时追加一条新修订，
 * support +1；遗忘也是追加墓碑（deleted: true），历史可审计、可回滚。
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  existsSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../kernel/ids.ts';
import { redactDeep } from '../../kernel/redact.ts';
import type { Lesson, LessonKind, LessonSeed } from './types.ts';

export const LESSON_GENESIS = 'sha256:genesis';

export interface LessonStoreOptions {
  root: string;
  fsync?: boolean;
  now?: () => Date;
  /** 派生索引；JSONL 仍是真相 */
  index?: LessonIndexLike;
}

export interface LessonIndexLike {
  upsertLesson(lesson: Lesson): void;
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function hashOf(record: Record<string, unknown>): string {
  const { hash: _ignored, ...body } = record;
  return sha256(JSON.stringify(body));
}

export interface LessonSearchQuery {
  kind?: LessonKind;
  signature?: string;
  limit?: number;
}

export class LessonStore {
  readonly root: string;
  readonly file: string;
  private readonly fsync: boolean;
  private readonly now: () => Date;
  private readonly index?: LessonIndexLike;
  private latest = new Map<string, Lesson>();
  private lastHash = LESSON_GENESIS;
  private corrupted = false;
  private fd: number | null = null;

  constructor(options: LessonStoreOptions) {
    this.root = options.root;
    this.file = join(options.root, 'lessons.jsonl');
    this.fsync = options.fsync ?? true;
    this.now = options.now ?? (() => new Date());
    this.index = options.index;
    this.load();
  }

  get isCorrupted(): boolean {
    return this.corrupted;
  }

  get chainHead(): string {
    return this.lastHash;
  }

  /** 追加一个候选；同键自动并成修订 */
  append(seed: LessonSeed): Lesson {
    if (this.corrupted) {
      throw new HarnessError('MEMORY_CORRUPT', `Lesson 哈希链损坏，拒绝继续写入：${this.file}`);
    }
    const existing = this.findEquivalent(seed);
    const ts = this.now().toISOString();
    const record: Record<string, unknown> = existing
      ? {
          ...existing,
          confidence: round(Math.min(1, existing.confidence + 0.05)),
          support: existing.support + 1,
          sourceEpisodes: [...new Set([...existing.sourceEpisodes, ...seed.sourceEpisodes])].slice(-5),
          ts,
          deleted: false,
          prevHash: this.lastHash,
        }
      : {
          lessonId: `ls_${sha256(`${seed.kind}|${seed.signature}|${seed.text}`).slice(7, 19)}`,
          kind: seed.kind,
          text: seed.text,
          signature: seed.signature,
          appliesTo: seed.appliesTo,
          confidence: seed.confidence,
          support: 1,
          contradict: 0,
          ttlDays: seed.ttlDays,
          sourceEpisodes: seed.sourceEpisodes.slice(-5),
          ts,
          deleted: false,
          prevHash: this.lastHash,
        };
    const disk = redactDeep(record);
    record.hash = hashOf(disk);
    disk.hash = record.hash;
    this.write(record as unknown as Lesson, disk as unknown as Lesson);
    return record as unknown as Lesson;
  }

  /** 遗忘：追加墓碑 */
  forget(lessonId: string): Lesson | null {
    const existing = this.latest.get(lessonId);
    if (!existing || existing.deleted) return null;
    const record: Record<string, unknown> = {
      ...existing,
      deleted: true,
      ts: this.now().toISOString(),
      prevHash: this.lastHash,
    };
    const disk = redactDeep(record);
    record.hash = hashOf(disk);
    disk.hash = record.hash;
    this.write(record as unknown as Lesson, disk as unknown as Lesson);
    return record as unknown as Lesson;
  }

  get(lessonId: string): Lesson | null {
    const lesson = this.latest.get(lessonId);
    return lesson && !lesson.deleted ? lesson : null;
  }

  list(query: LessonSearchQuery = {}): Lesson[] {
    const limit = Math.max(1, Math.min(1000, query.limit ?? 100));
    const lessons = [...this.latest.values()]
      .filter((lesson) => !lesson.deleted)
      .filter((lesson) => (query.kind ? lesson.kind === query.kind : true))
      .filter((lesson) => (query.signature ? lesson.signature === query.signature : true))
      .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
    return lessons.slice(0, limit);
  }

  /** 只做字面匹配；打分与排序在 capsule.ts（检索策略可独立演进） */
  search(query: string, options: LessonSearchQuery = {}): Lesson[] {
    const tokens = tokenize(query);
    if (tokens.length === 0) return this.list(options);
    const matched = this.list({ ...options, limit: 1000 }).filter((lesson) => {
      const text = `${lesson.text} ${lesson.kind} ${lesson.appliesTo.join(' ')}`.toLowerCase();
      return tokens.some((token) => text.includes(token));
    });
    return matched.slice(0, Math.max(1, Math.min(1000, options.limit ?? 10)));
  }

  close(): void {
    if (this.fd === null) return;
    try {
      if (this.fsync) fsyncSync(this.fd);
      closeSync(this.fd);
    } catch {
      // 已关闭
    }
    this.fd = null;
  }

  private findEquivalent(seed: LessonSeed): Lesson | undefined {
    for (const lesson of this.latest.values()) {
      if (lesson.deleted) continue;
      if (lesson.kind === seed.kind && lesson.signature === seed.signature && lesson.text === seed.text) {
        return lesson;
      }
    }
    return undefined;
  }

  private write(record: Lesson, disk: Lesson = record): void {
    mkdirSync(this.root, { recursive: true });
    if (this.fd === null) this.fd = openSync(this.file, 'a');
    const line = `${JSON.stringify(disk)}\n`;
    writeSync(this.fd, line);
    if (this.fsync) fsyncSync(this.fd);
    this.latest.set(record.lessonId, record);
    this.lastHash = record.hash!;
    this.index?.upsertLesson(record);
  }

  private load(): void {
    if (!existsSync(this.file)) return;
    const text = readFileSync(this.file, 'utf8');
    if (text.length === 0) return;
    const lines = text.split('\n');
    let offset = 0;
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const isLast = index === lines.length - 1;
      if (line === '') continue;

      let parsed: Lesson | null = null;
      try {
        parsed = JSON.parse(line) as Lesson;
      } catch {
        parsed = null;
      }
      const valid =
        parsed !== null &&
        typeof parsed.hash === 'string' &&
        parsed.prevHash === this.lastHash &&
        hashOf(parsed as unknown as Record<string, unknown>) === parsed.hash;

      if (valid) {
        this.latest.set(parsed!.lessonId, parsed!);
        this.lastHash = parsed!.hash!;
        offset += Buffer.byteLength(line, 'utf8') + 1;
        continue;
      }

      // 只容忍写到一半的尾巴；中间损坏 = 不再信任这份文件
      if (isLast) {
        try {
          truncateSync(this.file, offset);
        } catch {
          this.corrupted = true;
        }
      } else {
        this.corrupted = true;
      }
      break;
    }
  }
}

function tokenize(text: string): string[] {
  return (text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((token) => token.length >= 2);
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
