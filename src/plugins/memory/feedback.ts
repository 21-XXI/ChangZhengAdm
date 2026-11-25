/**
 * 用户反馈：对单条 Episode 的 up/down，作为客观奖励的 tie-breaker。
 * 只追加、只影响后续检索/打分；不改写已归档 Episode（历史不可变）。
 */

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../kernel/ids.ts';

export type FeedbackSignal = 'up' | 'down';

export interface FeedbackRecord {
  episodeId: string;
  signal: FeedbackSignal;
  ts: string;
}

export class FeedbackStore {
  readonly root: string;
  readonly file: string;
  private latest = new Map<string, FeedbackSignal>();
  private fd: number | null = null;

  constructor(options: { root: string; fsync?: boolean }) {
    this.root = options.root;
    this.file = join(options.root, 'feedback.jsonl');
    this.fsync = options.fsync ?? true;
    this.load();
  }

  private readonly fsync: boolean;

  signalFor(episodeId: string): FeedbackSignal | null {
    return this.latest.get(episodeId) ?? null;
  }

  set(episodeId: string, signal: FeedbackSignal, now = new Date()): FeedbackRecord {
    if (!episodeId || (signal !== 'up' && signal !== 'down')) {
      throw new HarnessError('FEEDBACK_INVALID', 'feedback 需要 episodeId 与 up/down');
    }
    const record: FeedbackRecord = { episodeId, signal, ts: now.toISOString() };
    mkdirSync(this.root, { recursive: true });
    if (this.fd === null) this.fd = openSync(this.file, 'a');
    const line = `${JSON.stringify(record)}\n`;
    writeSync(this.fd, line);
    if (this.fsync) fsyncSync(this.fd);
    this.latest.set(episodeId, signal);
    return record;
  }

  counts(): { up: number; down: number } {
    let up = 0;
    let down = 0;
    for (const signal of this.latest.values()) {
      if (signal === 'up') up += 1;
      else down += 1;
    }
    return { up, down };
  }

  list(limit = 100): FeedbackRecord[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line) as FeedbackRecord;
        } catch {
          return null;
        }
      })
      .filter((record): record is FeedbackRecord => record !== null)
      .slice(-limit);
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

  private load(): void {
    if (!existsSync(this.file)) return;
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as FeedbackRecord;
        if (parsed.episodeId && (parsed.signal === 'up' || parsed.signal === 'down')) {
          this.latest.set(parsed.episodeId, parsed.signal);
        }
      } catch {
        // 坏行跳过
      }
    }
  }
}
