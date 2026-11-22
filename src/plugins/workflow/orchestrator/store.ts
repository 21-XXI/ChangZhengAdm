/**
 * 运行记录持久化（账本落盘）。
 *
 * 为什么值得单独一层：没有历史数据，"省没省 token"就只是感觉。
 * 落盘之后才能做两件真事：
 *   1. 重启后运行视图还在（不再一重启就清空）
 *   2. 按 profile 聚合出"哪个角色最贵、哪个角色重试最多"
 *
 * 写入用「临时文件 + rename」：rename 在同一分区上是原子的，
 * 这样进程在写一半时被杀，也不会留下半个 JSON。
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Run } from './types.ts';

export interface ProfileLedger {
  nodes: number;
  inputTokens: number;
  outputTokens: number;
  steps: number;
  retries: number;
}

export interface LedgerSummary {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  steps: number;
  retries: number;
  byProfile: Record<string, ProfileLedger>;
}

export class RunStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  save(run: Run): void {
    const path = join(this.dir, `${run.id}.json`);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(run, null, 2)}\n`, 'utf8');
    renameSync(tmp, path);
  }

  list(): Run[] {
    const runs: Run[] = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        runs.push(JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as Run);
      } catch {
        // 坏文件跳过，不阻塞列表
      }
    }
    return runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
  }

  get(id: string): Run | null {
    try {
      return JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8')) as Run;
    } catch {
      return null;
    }
  }

  /** 按 profile 聚合：哪个角色最贵、哪个角色重试最多 */
  aggregate(): LedgerSummary {
    const summary: LedgerSummary = {
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      steps: 0,
      retries: 0,
      byProfile: {},
    };

    for (const run of this.list()) {
      summary.runs++;
      summary.inputTokens += run.ledger.inputTokens;
      summary.outputTokens += run.ledger.outputTokens;
      summary.steps += run.ledger.steps;
      summary.retries += run.ledger.retries;

      for (const node of run.nodes) {
        const bucket = (summary.byProfile[node.profile] ??= {
          nodes: 0,
          inputTokens: 0,
          outputTokens: 0,
          steps: 0,
          retries: 0,
        });
        bucket.nodes++;
        bucket.inputTokens += node.ledger.inputTokens;
        bucket.outputTokens += node.ledger.outputTokens;
        bucket.steps += node.ledger.steps;
        bucket.retries += node.ledger.retries;
      }
    }

    return summary;
  }
}
