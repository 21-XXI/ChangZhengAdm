/**
 * 进程内计数器：只做低成本的运维观测，不引入指标服务。
 * 通过 /api/metrics 暴露快照；进程重启即清零（持久化指标不在本地工具的目标内）。
 */

export class Metrics {
  readonly startedAt = Date.now();
  private counters = new Map<string, number>();

  inc(name: string, by = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }

  get(name: string): number {
    return this.counters.get(name) ?? 0;
  }

  snapshot(): { uptimeMs: number; counters: Record<string, number> } {
    return {
      uptimeMs: Date.now() - this.startedAt,
      counters: Object.fromEntries([...this.counters.entries()].sort(([a], [b]) => (a < b ? -1 : 1))),
    };
  }
}
