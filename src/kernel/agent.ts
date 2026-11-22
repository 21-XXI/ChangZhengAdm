/**
 * Agent：对外的门面。持有 inbox（next-step / next-turn 两条队列）与取消句柄。
 *
 * 两条队列的意义：
 * - next-turn：用户新说的一句话，等这一轮跑完再进来。
 * - next-step：用户在这一轮跑到一半时插话（"先别改，先看下日志"），下一步就带上。
 */

import type { TurnEndReason } from './events.ts';
import type { LoopDeps, TurnResult } from './loop.ts';
import { runTurn } from './loop.ts';

export type InboxMode = 'next-turn' | 'next-step';

export class Agent {
  readonly deps: LoopDeps;

  private nextStep: string[] = [];
  private nextTurn: string[] = [];
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private turnCounter = 0;
  private lastResult: TurnResult | null = null;
  private abortReason: string | null = null;

  constructor(deps: LoopDeps) {
    this.deps = deps;
  }

  get session() {
    return this.deps.session;
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  get lastTurn(): TurnResult | null {
    return this.lastResult;
  }

  send(text: string, mode: InboxMode = 'next-turn'): Promise<void> {
    if (!text.trim()) return Promise.resolve();
    if (mode === 'next-step') this.nextStep.push(text);
    else this.nextTurn.push(text);
    return this.wake();
  }

  /** 运行中插话：下一步立刻带上 */
  steer(text: string): Promise<void> {
    return this.send(text, 'next-step');
  }

  abort(reason = 'user'): void {
    this.abortReason = reason;
    // 取消即丢弃排队输入：用户按了中断，通常接下来要自己重新描述
    this.nextStep = [];
    this.nextTurn = [];
    this.controller?.abort();
  }

  async waitIdle(): Promise<void> {
    while (this.running) {
      await this.running;
    }
  }

  private wake(): Promise<void> {
    if (!this.running) {
      this.running = this.drain().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.nextStep.length > 0 || this.nextTurn.length > 0) {
      const claimed: string[] = [];
      claimed.push(...this.nextStep.splice(0, this.nextStep.length));
      const turnMessage = this.nextTurn.shift();
      if (turnMessage !== undefined) claimed.push(turnMessage);
      if (claimed.length === 0) break;

      const controller = new AbortController();
      this.controller = controller;
      this.abortReason = null;
      const turn = ++this.turnCounter;

      try {
        this.lastResult = await runTurn(this.deps, turn, claimed, controller.signal);
      } finally {
        this.controller = null;
      }

      const reason: TurnEndReason | undefined = this.lastResult?.reason;
      if (reason && reason.kind !== 'complete') break;
    }
  }
}
