/**
 * SQLite 索引：会话 / Episode / Lesson 的派生查询层。
 *
 * JSONL 仍是唯一真相；索引随时可以从文件重建，坏了/删了不影响数据。
 * 用 Node 24 自带的 node:sqlite（无额外依赖），WAL 模式避免多个连接互相阻塞。
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionMeta } from './events.ts';
import type { Episode, Lesson } from '../plugins/memory/types.ts';

export interface SessionIndexRow {
  id: string;
  title: string;
  cwd?: string;
  model?: string;
  mode?: string;
  workspaceId?: string;
  createdAt: string;
  updatedAt: string;
  events: number;
  lastSeq: number;
  internal: boolean;
}

export interface EpisodeIndexRow {
  episodeId: string;
  sessionId?: string;
  runId?: string;
  signature?: string;
  ts: string;
  kind?: string;
  learnable: boolean;
  evidence?: string;
  reward?: number;
  delta?: number;
  text: string;
}

export interface LessonIndexRow {
  lessonId: string;
  kind: string;
  signature: string;
  text: string;
  appliesTo: string[];
  confidence: number;
  support: number;
  ts: string;
  deleted: boolean;
}

export class IndexStore {
  readonly file: string;
  private db: DatabaseSync;
  private closed = false;

  constructor(file: string) {
    this.file = file;
    mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 3000');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        cwd TEXT,
        model TEXT,
        mode TEXT,
        workspace_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        events INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER NOT NULL DEFAULT 0,
        internal INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

      CREATE TABLE IF NOT EXISTS episodes (
        episode_id TEXT PRIMARY KEY,
        session_id TEXT,
        run_id TEXT,
        signature TEXT,
        ts TEXT NOT NULL,
        kind TEXT,
        learnable INTEGER NOT NULL DEFAULT 0,
        evidence TEXT,
        reward REAL,
        delta REAL,
        text TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_episodes_ts ON episodes(ts DESC);

      CREATE TABLE IF NOT EXISTS lessons (
        lesson_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        signature TEXT NOT NULL,
        text TEXT NOT NULL,
        applies_to TEXT NOT NULL DEFAULT '[]',
        confidence REAL NOT NULL DEFAULT 0,
        support INTEGER NOT NULL DEFAULT 0,
        ts TEXT NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_lessons_ts ON lessons(ts DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(episode_id UNINDEXED, text);
      CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(lesson_id UNINDEXED, text);
    `);
  }

  /* -------------------------------- sessions -------------------------------- */

  upsertSession(meta: SessionMeta, opts: { title?: string; events?: number; lastSeq?: number } = {}): void {
    if (this.closed) return;
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO sessions(id, title, cwd, model, mode, workspace_id, created_at, updated_at, events, last_seq, internal)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = COALESCE(sessions.title, excluded.title),
        model = COALESCE(excluded.model, sessions.model),
        mode = COALESCE(excluded.mode, sessions.mode),
        updated_at = excluded.updated_at,
        events = CASE WHEN excluded.events > 0 THEN excluded.events ELSE sessions.events END,
        last_seq = MAX(sessions.last_seq, excluded.last_seq)
    `).run(
      meta.id,
      opts.title ?? null,
      meta.cwd ?? null,
      meta.model ?? null,
      meta.mode ?? null,
      meta.workspaceId ?? null,
      meta.createdAt,
      now,
      opts.events ?? 0,
      opts.lastSeq ?? 0,
      meta.internal ? 1 : 0,
    );
  }

  touchSession(id: string, opts: { events: number; lastSeq: number; title?: string; updatedAt?: string }): void {
    if (this.closed) return;
    this.db.prepare(`
      UPDATE sessions
      SET events = events + ?,
          last_seq = MAX(last_seq, ?),
          title = COALESCE(title, ?),
          updated_at = ?
      WHERE id = ?
    `).run(opts.events, opts.lastSeq, opts.title ?? null, opts.updatedAt ?? new Date().toISOString(), id);
  }

  removeSession(id: string): void {
    if (this.closed) return;
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  listSessions(limit = 200): SessionIndexRow[] {
    const rows = this.db.prepare(`
      SELECT id, title, cwd, model, mode, workspace_id, created_at, updated_at, events, last_seq, internal
      FROM sessions ORDER BY updated_at DESC LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title ?? row.id),
      cwd: row.cwd ? String(row.cwd) : undefined,
      model: row.model ? String(row.model) : undefined,
      mode: row.mode ? String(row.mode) : undefined,
      workspaceId: row.workspace_id ? String(row.workspace_id) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      events: Number(row.events ?? 0),
      lastSeq: Number(row.last_seq ?? 0),
      internal: Number(row.internal ?? 0) === 1,
    }));
  }

  searchSessions(query: string, limit = 50): SessionIndexRow[] {
    const needle = `%${query.replace(/[%_]/g, '')}%`;
    const rows = this.db.prepare(`
      SELECT id, title, cwd, model, mode, workspace_id, created_at, updated_at, events, last_seq, internal
      FROM sessions
      WHERE title LIKE ? OR cwd LIKE ? OR id LIKE ? OR model LIKE ?
      ORDER BY updated_at DESC LIMIT ?
    `).all(needle, needle, needle, needle, limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      title: String(row.title ?? row.id),
      cwd: row.cwd ? String(row.cwd) : undefined,
      model: row.model ? String(row.model) : undefined,
      mode: row.mode ? String(row.mode) : undefined,
      workspaceId: row.workspace_id ? String(row.workspace_id) : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      events: Number(row.events ?? 0),
      lastSeq: Number(row.last_seq ?? 0),
      internal: Number(row.internal ?? 0) === 1,
    }));
  }

  sessionCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get() as { n?: number }).n ?? 0);
  }

  /* -------------------------------- episodes -------------------------------- */

  upsertEpisode(episode: Episode): void {
    if (this.closed) return;
    const text = [
      episode.signature ?? '',
      episode.task?.brief ?? '',
      episode.outcome?.failure ?? '',
    ]
      .filter(Boolean)
      .join('\n');
    this.db.prepare(`
      INSERT INTO episodes(episode_id, session_id, run_id, signature, ts, kind, learnable, evidence, reward, delta, text)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(episode_id) DO UPDATE SET
        text = excluded.text,
        reward = excluded.reward,
        delta = excluded.delta
    `).run(
      episode.episodeId,
      episode.sessionId ?? null,
      episode.runId ?? null,
      episode.signature ?? null,
      episode.ts,
      episode.kind ?? null,
      episode.learnable ? 1 : 0,
      episode.evidence ?? null,
      typeof episode.reward?.scalar === 'number' ? episode.reward.scalar : null,
      typeof episode.reward?.delta === 'number' ? episode.reward.delta : null,
      text,
    );
    this.db.prepare('DELETE FROM episodes_fts WHERE episode_id = ?').run(episode.episodeId);
    this.db.prepare('INSERT INTO episodes_fts(episode_id, text) VALUES(?, ?)').run(episode.episodeId, text);
  }

  searchEpisodes(query: string, limit = 50): EpisodeIndexRow[] {
    const rows = this.safeFts('episodes_fts', 'episode_id', query, limit, 'episodes', (row) => ({
      episodeId: String(row.episode_id),
      sessionId: row.session_id ? String(row.session_id) : undefined,
      runId: row.run_id ? String(row.run_id) : undefined,
      signature: row.signature ? String(row.signature) : undefined,
      ts: String(row.ts),
      kind: row.kind ? String(row.kind) : undefined,
      learnable: Number(row.learnable ?? 0) === 1,
      evidence: row.evidence ? String(row.evidence) : undefined,
      reward: row.reward === null || row.reward === undefined ? undefined : Number(row.reward),
      delta: row.delta === null || row.delta === undefined ? undefined : Number(row.delta),
      text: String(row.text ?? ''),
    }));
    return rows;
  }

  episodeCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM episodes').get() as { n?: number }).n ?? 0);
  }

  /* -------------------------------- lessons -------------------------------- */

  upsertLesson(lesson: Lesson): void {
    if (this.closed) return;
    this.db.prepare(`
      INSERT INTO lessons(lesson_id, kind, signature, text, applies_to, confidence, support, ts, deleted)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lesson_id) DO UPDATE SET
        confidence = excluded.confidence,
        support = excluded.support,
        ts = excluded.ts,
        deleted = excluded.deleted
    `).run(
      lesson.lessonId,
      lesson.kind,
      lesson.signature,
      lesson.text,
      JSON.stringify(lesson.appliesTo ?? []),
      lesson.confidence,
      lesson.support,
      lesson.ts,
      lesson.deleted ? 1 : 0,
    );
    this.db.prepare('DELETE FROM lessons_fts WHERE lesson_id = ?').run(lesson.lessonId);
    this.db.prepare('INSERT INTO lessons_fts(lesson_id, text) VALUES(?, ?)').run(lesson.lessonId, lesson.text);
  }

  searchLessons(query: string, limit = 50): LessonIndexRow[] {
    return this.safeFts('lessons_fts', 'lesson_id', query, limit, 'lessons', (row) => ({
      lessonId: String(row.lesson_id),
      kind: String(row.kind),
      signature: String(row.signature),
      text: String(row.text),
      appliesTo: (() => {
        try {
          const parsed = JSON.parse(String(row.applies_to ?? '[]'));
          return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch {
          return [];
        }
      })(),
      confidence: Number(row.confidence ?? 0),
      support: Number(row.support ?? 0),
      ts: String(row.ts),
      deleted: Number(row.deleted ?? 0) === 1,
    }));
  }

  lessonCount(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM lessons').get() as { n?: number }).n ?? 0);
  }

  private safeFts<T>(
    table: string,
    idColumn: string,
    query: string,
    limit: number,
    source: string,
    map: (row: Record<string, unknown>) => T,
  ): T[] {
    const terms = query
      .split(/\s+/)
      .map((term) => term.replace(/["']/g, '').trim())
      .filter(Boolean)
      .map((term) => `"${term}"`);
    if (terms.length === 0) return [];
    try {
      const matches = this.db
        .prepare(`SELECT ${idColumn} AS id FROM ${table} WHERE ${table} MATCH ? LIMIT ?`)
        .all(terms.join(' OR '), limit) as Array<{ id?: string }>;
      const ids = matches.map((row) => String(row.id)).filter(Boolean);
      if (ids.length > 0) {
        const rows = this.db
          .prepare(`SELECT * FROM ${source} WHERE ${idColumn} IN (${ids.map(() => '?').join(', ')})`)
          .all(...ids) as Array<Record<string, unknown>>;
        return rows.map(map);
      }
    } catch {
      // FTS 语法/分词不适用时退回 LIKE（中文短词尤其明显）
    }
    try {
      const needle = `%${query.replace(/[%_]/g, '')}%`;
      const rows = this.db
        .prepare(`SELECT * FROM ${source} WHERE text LIKE ? LIMIT ?`)
        .all(needle, limit) as Array<Record<string, unknown>>;
      return rows.map(map);
    } catch {
      return [];
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // 已关闭
    }
  }
}
