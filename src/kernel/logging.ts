/**
 * 本地结构化日志：JSONL 追加到 <workspace>/.harness/logs/harness.jsonl。
 *
 * - 字段先脱敏再落盘（和 session/Episode 同一条规则）；
 * - 按大小轮转，只保留上一份 .1，避免日志无限长大；
 * - 没有配置日志文件时退化为 console（测试/一次性 CLI）。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactDeep } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

export interface LoggerOptions {
  file?: string;
  level?: LogLevel;
  /** 同时打到 console（默认 false；CLI 启动阶段可开） */
  mirror?: boolean;
  maxBytes?: number;
}

export class Logger {
  readonly file?: string;
  private readonly level: LogLevel;
  private readonly mirror: boolean;
  private readonly maxBytes: number;
  private writes = 0;

  constructor(options: LoggerOptions = {}) {
    this.file = options.file;
    this.level = options.level ?? (process.env.HARNESS_LOG_LEVEL as LogLevel) ?? 'info';
    this.mirror = options.mirror === true;
    this.maxBytes = Math.max(64 * 1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  debug(event: string, fields?: Record<string, unknown>): void {
    this.write('debug', event, fields);
  }

  info(event: string, fields?: Record<string, unknown>): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields?: Record<string, unknown>): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields?: Record<string, unknown>): void {
    this.write('error', event, fields);
  }

  private write(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
    if (RANK[level] < RANK[this.level]) return;
    const record = redactDeep({
      ts: new Date().toISOString(),
      level,
      event,
      ...(fields ?? {}),
    });
    const line = `${JSON.stringify(record)}\n`;
    if (this.file) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        this.rotateIfNeeded();
        appendFileSync(this.file, line, 'utf8');
      } catch {
        // 日志失败不能影响主流程
      }
    }
    if (this.mirror) {
      const text = `${record.ts} ${level.toUpperCase()} ${event}${fields ? ` ${JSON.stringify(fields)}` : ''}`;
      if (level === 'error') console.error(text);
      else if (level === 'warn') console.warn(text);
      else console.log(text);
    }
  }

  private rotateIfNeeded(): void {
    if (!this.file) return;
    this.writes += 1;
    if (this.writes % 100 !== 0) return;
    try {
      if (!existsSync(this.file)) return;
      if (statSync(this.file).size < this.maxBytes) return;
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // 轮转失败就继续写当前文件
    }
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  return new Logger(options);
}
