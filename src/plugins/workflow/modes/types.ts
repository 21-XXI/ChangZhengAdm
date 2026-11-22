/** 长程任务在聊天里显示的阶段进度（只推 UI，不投影进模型历史）。 */

import type { NodeLedger, NodeStatus, Run } from '../orchestrator/types.ts';

export type ProgressPhase = 'align' | 'plan' | 'run' | 'done' | 'error';

export interface ModeProgress {
  phase: ProgressPhase;
  /** 细粒度事件：align-start | align-done | graph | node-start | acceptance | retry | node-end | run-end | done | error */
  kind: string;
  text: string;
  nodeId?: string;
  title?: string;
  status?: NodeStatus | Run['status'];
  ledger?: NodeLedger;
}

export type ProgressListener = (progress: ModeProgress) => void;
