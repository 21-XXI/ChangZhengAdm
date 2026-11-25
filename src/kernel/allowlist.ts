/**
 * 审批白名单：把"这个命令/路径可以一直执行"持久化下来。
 *
 * 纪律：
 * - 规则是用户显式点"总是允许"才写入，模型不能自己添加；
 * - 只匹配明确的命令前缀或路径，不做模糊匹配；
 * - 文件在 <workspace>/.harness/approvals.json，原子写 + fsync；
 * - 匹配只决定“跳过审批”，不改变 scope 与沙箱边界。
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { HarnessError } from './ids.ts';

export interface AllowRule {
  id: string;
  tool: string;
  /** shell 用命令前缀；文件工具用路径 */
  match: string;
  note?: string;
  createdAt: string;
}

const MAX_MATCH = 200;

/** 从一次审批请求里提炼可白名单的文本（拿不到就返回 null） */
export function deriveAllowMatch(tool: string, args: Record<string, unknown>): string | null {
  if (typeof args.command === 'string' && args.command.trim()) {
    return args.command.trim().slice(0, MAX_MATCH);
  }
  if (typeof args.path === 'string' && args.path.trim()) {
    return args.path.trim().slice(0, MAX_MATCH);
  }
  return null;
}

/** 精确匹配命令/路径，或命令前缀（"pnpm test" 覆盖 "pnpm test --watch"） */
export function ruleMatches(rule: { tool: string; match: string }, tool: string, args: Record<string, unknown>): boolean {
  if (rule.tool !== tool) return false;
  const raw = typeof args.command === 'string' ? args.command : typeof args.path === 'string' ? args.path : '';
  const text = raw.trim();
  if (!text) return false;
  return text === rule.match || text.startsWith(`${rule.match} `);
}

export class AllowlistStore {
  readonly file: string;
  private readonly now: () => Date;

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
  }

  list(): AllowRule[] {
    return this.load().sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  add(input: { tool: string; match: string; note?: string }): AllowRule {
    const tool = (input.tool ?? '').trim();
    const match = (input.match ?? '').trim();
    if (!tool) throw new HarnessError('ALLOWLIST_INVALID', 'tool 不能为空');
    if (!match || match.length > MAX_MATCH) {
      throw new HarnessError('ALLOWLIST_INVALID', `match 必须在 1..${MAX_MATCH} 字符`);
    }
    const rules = this.load();
    const existing = rules.find((rule) => rule.tool === tool && rule.match === match);
    if (existing) return existing;
    const rule: AllowRule = {
      id: `ap_${createHash('sha256').update(`${tool}|${match}|${this.now().toISOString()}`).digest('hex').slice(0, 8)}`,
      tool,
      match,
      note: input.note,
      createdAt: this.now().toISOString(),
    };
    rules.push(rule);
    this.save(rules);
    return rule;
  }

  remove(id: string): boolean {
    const rules = this.load();
    const next = rules.filter((rule) => rule.id !== id);
    if (next.length === rules.length) return false;
    this.save(next);
    return true;
  }

  match(tool: string, args: Record<string, unknown>): AllowRule | null {
    for (const rule of this.load()) {
      if (ruleMatches(rule, tool, args)) return rule;
    }
    return null;
  }

  private load(): AllowRule[] {
    if (!existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { rules?: unknown };
      if (!Array.isArray(parsed.rules)) return [];
      return parsed.rules.filter((item): item is AllowRule => {
        const rule = item as AllowRule;
        return Boolean(rule) && typeof rule.id === 'string' && typeof rule.tool === 'string' && typeof rule.match === 'string';
      });
    } catch {
      // 坏文件按空处理：白名单不能因为一条坏 JSON 就拦住所有操作
      return [];
    }
  }

  private save(rules: AllowRule[]): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    const text = `${JSON.stringify({ version: 1, rules }, null, 2)}\n`;
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}
