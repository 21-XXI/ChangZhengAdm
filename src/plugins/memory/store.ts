/**
 * 记忆库：append-only + 哈希链 + 逐条 fsync。
 *
 * 为什么不是文件系统式记忆：这里没有"给 agent 写笔记的目录"，只有由内核事件生成的
 * Episode。目录格式是内部存储细节；读只有工具与 UI 两条路（docs/memory-rl.md §3）。
 *
 * 崩溃恢复：加载时逐行校验哈希链；只有最后一行可能是半条（写到一半被杀），
 * 截断它并保留其余；中间行损坏则标记 corrupted，拒绝继续追加，等人工处理。
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../kernel/ids.ts';
import { redactDeep } from '../../kernel/redact.ts';
import type {
  Episode,
  EpisodeFilter,
  EpisodeSeed,
  MemorySummary,
} from './types.ts';

export const GENESIS_HASH = 'sha256:genesis';
const SEGMENT_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export interface MemoryStoreOptions {
  /** 记忆根目录（通常是 <workspace>/.harness/memory） */
  root: string;
  /** 每条写入后 fsync；测试里可以关掉换取速度 */
  fsync?: boolean;
  /** 注入时钟，便于测试分段 */
  now?: () => Date;
  /** Episode 保留天数：更早的分段移到 archive/；0 表示不归档 */
  retentionDays?: number;
  /** 派生索引；JSONL 仍是真相 */
  index?: EpisodeIndexLike;
}

export interface EpisodeIndexLike {
  upsertEpisode(episode: Episode): void;
}

interface Loaded {
  episodes: Episode[];
  segments: string[];
  corrupted: boolean;
  lastHash: string;
}

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

/** 哈希只覆盖业务字段：hash 自己不进摘要 */
function hashOf(record: Record<string, unknown>): string {
  const { hash: _ignored, ...body } = record;
  return sha256(JSON.stringify(body));
}

export class MemoryStore {
  readonly root: string;
  private readonly fsync: boolean;
  private readonly now: () => Date;
  private readonly retentionDays: number;
  private readonly index?: EpisodeIndexLike;
  private loaded: Loaded;
  private currentSegment: string | null = null;
  private appendFd: number | null = null;

  constructor(options: MemoryStoreOptions) {
    if (!options.root) throw new HarnessError('MEMORY_ROOT_REQUIRED', '记忆库需要 root 目录');
    this.root = options.root;
    this.fsync = options.fsync ?? true;
    this.now = options.now ?? (() => new Date());
    this.retentionDays = options.retentionDays ?? 90;
    this.index = options.index;
    this.loaded = { episodes: [], segments: [], corrupted: false, lastHash: GENESIS_HASH };
    this.archiveOldEpisodes();
    this.load();
  }

  get episodesDir(): string {
    return join(this.root, 'episodes');
  }

  get corrupted(): boolean {
    return this.loaded.corrupted;
  }

  get lastHash(): string {
    return this.loaded.lastHash;
  }

  /** 逐条追加；返回落盘后的 Episode（含 hash） */
  append(seed: EpisodeSeed): Episode {
    if (this.loaded.corrupted) {
      throw new HarnessError(
        'MEMORY_CORRUPT',
        `记忆库哈希链损坏，拒绝继续写入：${this.episodesDir}（先备份再修复）`,
      );
    }

    const ts = seed.ts || this.now().toISOString();
    const body: Record<string, unknown> = { ...seed, ts, prevHash: this.loaded.lastHash };
    // 哈希与落盘都基于脱敏后的内容：链在重新加载时仍然可验证
    const redactedBody = redactDeep(body);
    const record: Episode = { ...(body as unknown as Episode), hash: hashOf(redactedBody) };
    const segment = `${ts.slice(0, 10)}.jsonl`;
    mkdirSync(this.episodesDir, { recursive: true });
    if (this.currentSegment !== segment) {
      this.closeFd();
      this.currentSegment = segment;
      if (!this.loaded.segments.includes(segment)) this.loaded.segments.push(segment);
    }
    if (this.appendFd === null) {
      this.appendFd = openSync(join(this.episodesDir, segment), 'a');
    }

    const line = `${JSON.stringify({ ...redactedBody, hash: record.hash })}\n`;
    writeSync(this.appendFd, line);
    if (this.fsync) fsyncSync(this.appendFd);

    this.loaded.episodes.push(record);
    this.loaded.lastHash = record.hash!;
    this.loaded.segments.sort();
    this.index?.upsertEpisode(record);
    return record;
  }

  list(filter: EpisodeFilter = {}): Episode[] {
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const matched = this.loaded.episodes.filter((episode) => {
      if (filter.sessionId && episode.sessionId !== filter.sessionId) return false;
      if (filter.runId && episode.runId !== filter.runId) return false;
      if (filter.kind && episode.kind !== filter.kind) return false;
      if (filter.learnable !== undefined && episode.learnable !== filter.learnable) return false;
      return true;
    });
    // 新→旧：记忆检索与 UI 都按这个序
    return matched.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0)).slice(0, limit);
  }

  summary(): MemorySummary {
    const episodes = this.loaded.episodes;
    const scored = episodes.filter((episode) => typeof episode.reward.scalar === 'number');
    const mean = (values: number[]): number | null =>
      values.length === 0 ? null : round(values.reduce((sum, value) => sum + value, 0) / values.length);
    const recent = episodes
      .filter((episode) => typeof episode.reward.delta === 'number')
      .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
      .slice(0, 20);
    return {
      total: episodes.length,
      strong: episodes.filter((episode) => episode.evidence === 'strong').length,
      weak: episodes.filter((episode) => episode.evidence === 'weak').length,
      learnable: episodes.filter((episode) => episode.learnable).length,
      meanReward: mean(scored.map((episode) => episode.reward.scalar!)),
      recentDelta: mean(recent.map((episode) => episode.reward.delta!)),
      corrupted: this.loaded.corrupted,
      segments: [...this.loaded.segments],
      lastHash: this.loaded.lastHash === GENESIS_HASH ? null : this.loaded.lastHash,
    };
  }

  /**
   * 同签名的参考值：最近 5 条可学习 Episode 的 scalar 均值。
   * 没有参照返回 null（Δr 就留空，不编数字）。
   */
  referenceFor(signature: string, excludeId?: string): number | null {
    const candidates = this.loaded.episodes.filter(
      (episode) =>
        episode.signature === signature &&
        episode.learnable &&
        typeof episode.reward.scalar === 'number' &&
        episode.episodeId !== excludeId,
    );
    if (candidates.length === 0) return null;
    const recent = candidates
      .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0))
      .slice(0, 5);
    return round(recent.reduce((sum, episode) => sum + episode.reward.scalar!, 0) / recent.length);
  }

  close(): void {
    this.closeFd();
  }

  private closeFd(): void {
    if (this.appendFd === null) return;
    try {
      if (this.fsync) fsyncSync(this.appendFd);
      closeSync(this.appendFd);
    } catch {
      // 关不上不影响已写入的数据
    }
    this.appendFd = null;
  }

  private load(): void {
    mkdirSync(this.episodesDir, { recursive: true });
    const segments = readdirSync(this.episodesDir)
      .filter((name) => SEGMENT_PATTERN.test(name))
      .sort();

    const episodes: Episode[] = [];
    let lastHash = this.archivedAnchor();
    let corrupted = false;

    for (const segment of segments) {
      const result = this.readSegment(join(this.episodesDir, segment), lastHash);
      episodes.push(...result.episodes);
      lastHash = result.lastHash;
      if (result.corrupted) corrupted = true;
    }

    this.loaded = { episodes, segments, corrupted, lastHash };
  }

  /** 超过保留期的 Episode 分段移到 archive/，并在 archive/index.json 记录链锚点 */
  private archiveOldEpisodes(): void {
    if (!(this.retentionDays > 0)) return;
    mkdirSync(this.episodesDir, { recursive: true });
    const cutoff = new Date(this.now().getTime() - this.retentionDays * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    const old = readdirSync(this.episodesDir)
      .filter((name) => SEGMENT_PATTERN.test(name) && name.slice(0, 10) < cutoff)
      .sort();
    if (old.length === 0) return;

    const archiveDir = join(this.root, 'archive', 'episodes');
    mkdirSync(archiveDir, { recursive: true });
    for (const name of old) {
      let target = join(archiveDir, name);
      if (existsSync(target)) target = join(archiveDir, `${name.slice(0, 10)}.${Date.now()}.jsonl`);
      renameSync(join(this.episodesDir, name), target);
    }

    const archived = readdirSync(archiveDir).filter((name) => name.endsWith('.jsonl')).sort();
    let lastHash = GENESIS_HASH;
    if (archived.length > 0) {
      const file = join(archiveDir, archived[archived.length - 1]);
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      for (let index = lines.length - 1; index >= 0; index--) {
        try {
          const parsed = JSON.parse(lines[index]) as Episode;
          if (typeof parsed.hash === 'string') {
            lastHash = parsed.hash;
            break;
          }
        } catch {
          // 跳过坏的尾行
        }
      }
    }
    writeFileSync(
      join(archiveDir, 'index.json'),
      `${JSON.stringify({ lastHash, segments: archived, archivedAt: this.now().toISOString() }, null, 2)}\n`,
      'utf8',
    );
  }

  /** 读归档锚点；没有归档时从 genesis 开始 */
  private archivedAnchor(): string {
    const file = join(this.root, 'archive', 'episodes', 'index.json');
    if (!existsSync(file)) return GENESIS_HASH;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { lastHash?: unknown };
      return typeof parsed.lastHash === 'string' ? parsed.lastHash : GENESIS_HASH;
    } catch {
      return GENESIS_HASH;
    }
  }

  /** 读一个分段；只容忍"最后一行写了一半"，中间损坏直接标记 */
  private readSegment(
    file: string,
    startHash: string,
  ): { episodes: Episode[]; lastHash: string; corrupted: boolean } {
    if (!existsSync(file)) return { episodes: [], lastHash: startHash, corrupted: false };
    const text = readFileSync(file, 'utf8');
    if (text.length === 0) return { episodes: [], lastHash: startHash, corrupted: false };

    const lines = text.split('\n');
    const episodes: Episode[] = [];
    let lastHash = startHash;
    let offset = 0;
    let corrupted = false;

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const isLast = index === lines.length - 1;
      if (line === '') {
        // 文件以 \n 结尾时会多出一个空串：不是数据行
        continue;
      }

      let parsed: Episode | null = null;
      try {
        parsed = JSON.parse(line) as Episode;
      } catch {
        parsed = null;
      }

      const valid =
        parsed !== null &&
        typeof parsed.hash === 'string' &&
        parsed.prevHash === lastHash &&
        hashOf(parsed as unknown as Record<string, unknown>) === parsed.hash;

      if (valid) {
        episodes.push(parsed!);
        lastHash = parsed!.hash!;
        offset += Buffer.byteLength(line, 'utf8') + 1;
        continue;
      }

      if (isLast) {
        // 半条记录：截掉，保留前面完整的数据
        try {
          truncateSync(file, offset);
        } catch {
          corrupted = true;
        }
      } else {
        corrupted = true;
      }
      break;
    }

    return { episodes, lastHash, corrupted };
  }
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
