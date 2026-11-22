/**
 * 会话执行器接口：Web 服务只关心"发一句话、等它跑完、能中断"。
 *
 * 实现只有一种：Agent。三种模式都是普通对话循环，区别在系统提示词与工具：
 * - standard：默认工具；
 * - ptc：多一个 ptc 批量工具；
 * - long-horizon：默认系统 agent + task_plan / task_run 编排角色。
 */

import type { TurnResult } from './loop.ts';
import type { Session } from './session.ts';

export interface SessionRunner {
  readonly session: Session;
  readonly isRunning: boolean;
  /** 最近一轮的结果 */
  readonly lastTurn?: TurnResult | null;
  send(text: string): Promise<void>;
  /** 运行中插话：下一步带上 */
  steer(text: string): Promise<void>;
  abort(reason?: string): void;
  waitIdle(): Promise<void>;
}
