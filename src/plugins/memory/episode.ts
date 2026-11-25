/**
 * 把两类真实事件压成 Episode：
 *
 * 1. 会话轮次（turn/end）：证据通常是弱的（没有验收），只归档、不参与晋升；
 * 2. 编排运行（run-end）：每个节点一条，带验收结果 → 强证据。
 *
 * 这里只做纯函数转换，不碰文件与网络，方便单测。
 */

import { createHash } from 'node:crypto';
import type { EpisodeAcceptance, EpisodeSeed, EpisodeStatus } from './types.ts';
import { rewardForOutcome } from './reward.ts';

export function signatureOf(text: string): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return `sig:${createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16)}`;
}

/* ------------------------------- 编排运行 ------------------------------- */

export interface RunNodeLike {
  nodeId: string;
  title?: string;
  profile?: string;
  role?: { name?: string };
  status: string;
  acceptance?: Array<{ passed: boolean; summary?: string }>;
  ledger?: { inputTokens?: number; outputTokens?: number; steps?: number; retries?: number };
  durationMs?: number;
  error?: string;
}

export interface RunLike {
  id: string;
  kind?: 'orchestrated' | 'baseline';
  status: string;
  graph: { brief?: string; nodes?: Array<{ id: string; profile?: string; role?: { name?: string } }> };
  nodes: RunNodeLike[];
}

export interface EpisodeBuildContext {
  referenceFor: (signature: string) => number | null;
  model?: string;
  sandbox?: string;
  now?: () => Date;
}

const RUN_STATUS: Record<string, EpisodeStatus> = {
  passed: 'passed',
  failed: 'failed',
  blocked: 'blocked',
  unverified: 'unverified',
  pending: 'unverified',
  running: 'unverified',
};

/** 一个运行 → 每节点一条 Episode；基线运行按整段算一条参考 */
export function buildRunEpisodes(run: RunLike, context: EpisodeBuildContext): EpisodeSeed[] {
  const briefHash = signatureOf(run.graph.brief ?? run.id);
  const ts = (context.now?.() ?? new Date()).toISOString();
  const isBaseline = run.kind === 'baseline';
  const episodes: EpisodeSeed[] = [];

  for (const node of run.nodes) {
    const role = node.profile ?? node.role?.name ?? node.nodeId;
    const acceptance: EpisodeAcceptance | undefined = node.acceptance?.length
      ? {
          total: node.acceptance.length,
          passed: node.acceptance.filter((item) => item.passed).length,
        }
      : undefined;
    const ledger = node.ledger ?? {};
    const outcome = {
      status: RUN_STATUS[node.status] ?? 'unverified',
      acceptance,
      tokens: {
        input: ledger.inputTokens ?? 0,
        output: ledger.outputTokens ?? 0,
      },
      durationMs: node.durationMs,
      approvals: { asked: 0, rejected: 0 },
      failure: failureSummary(node),
    };

    const signature = isBaseline ? briefHash : `${briefHash}::${role}`;
    const reference = context.referenceFor(signature) ?? context.referenceFor(briefHash);
    const reward = rewardForOutcome(outcome, { steps: ledger.steps ?? 0 }, { reference });

    episodes.push({
      episodeId: `ep_${run.id}_${node.nodeId}`,
      kind: isBaseline ? 'baseline' : 'node',
      signature,
      runId: run.id,
      nodeId: node.nodeId,
      mode: 'long-horizon',
      task: { brief: run.graph.brief },
      actions: {
        tools: [],
        steps: ledger.steps ?? 0,
        retries: ledger.retries ?? 0,
        filesChanged: [],
      },
      outcome,
      reward: { scalar: reward.scalar, delta: reward.delta, components: reward.components, version: 'r1' },
      evidence: reward.evidence,
      learnable: reward.learnable,
      env: { platform: process.platform, model: context.model, sandbox: context.sandbox },
      ts,
    });
  }

  return episodes;
}

/** 失败原因：优先节点 error，其次不合格验收项的摘要 */
function failureSummary(node: RunNodeLike): string | undefined {
  if (node.error) return node.error.slice(0, 300);
  const failed = (node.acceptance ?? []).filter((item) => !item.passed && item.summary);
  if (failed.length === 0) return undefined;
  return failed.map((item) => item.summary).join('；').slice(0, 300);
}

/* ------------------------------- 会话轮次 ------------------------------- */

export interface TurnState {
  sessionId: string;
  mode?: string;
  model?: string;
  startedAtMs: number;
  steps: number;
  tools: Set<string>;
  files: Set<string>;
  tokens: { input: number; output: number };
  firstUserText?: string;
  tests: { ran: boolean; passed: boolean };
  testCommand?: string;
  approvals: { asked: number; rejected: number };
}

export interface SessionEventPayload {
  sessionId: string;
  mode?: string;
  model?: string;
  /** 事件类型；createTurnState 只需要会话/模式/模型，可省略 */
  type?: string;
  data?: unknown;
}

export function createTurnState(payload: SessionEventPayload, now = Date.now()): TurnState {
  return {
    sessionId: payload.sessionId,
    mode: payload.mode,
    model: payload.model,
    startedAtMs: now,
    steps: 0,
    tools: new Set(),
    files: new Set(),
    tokens: { input: 0, output: 0 },
    tests: { ran: false, passed: false },
    approvals: { asked: 0, rejected: 0 },
  };
}

const TEST_COMMAND = /(?:^|\s)(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b|\bvitest\b|\bjest\b|\bpytest\b|\bgo\s+test\b|\bcargo\s+test\b|\bdotnet\s+test\b/i;

/** 吸收一个会话事件；返回 true 表示这个事件是一轮的结束 */
export function absorbSessionEvent(state: TurnState, type: string, data: unknown): boolean {
  const payload = (data ?? {}) as Record<string, unknown>;
  switch (type) {
    case 'user/message': {
      const content = typeof payload.content === 'string' ? payload.content : '';
      if (!state.firstUserText && content) state.firstUserText = content;
      return false;
    }
    case 'assistant/message': {
      state.steps += 1;
      const usage = payload.usage as { input?: number; output?: number } | undefined;
      if (usage) {
        state.tokens.input += usage.input ?? 0;
        state.tokens.output += usage.output ?? 0;
      }
      return false;
    }
    case 'tool/call': {
      const name = typeof payload.name === 'string' ? payload.name : '';
      if (name) state.tools.add(name);
      const args = typeof payload.arguments === 'string' ? payload.arguments : '';
      try {
        const parsed = JSON.parse(args) as Record<string, unknown>;
        if ((name === 'write' || name === 'edit') && typeof parsed.path === 'string') {
          state.files.add(parsed.path);
        }
        if (name === 'shell' && typeof parsed.command === 'string' && TEST_COMMAND.test(parsed.command)) {
          state.tests.ran = true;
          if (!state.testCommand) state.testCommand = parsed.command.slice(0, 120);
        }
      } catch {
        // 工具参数坏了不影响记账
      }
      return false;
    }
    case 'tool/result': {
      const name = typeof payload.name === 'string' ? payload.name : '';
      const content = typeof payload.content === 'string' ? payload.content : '';
      if (name === 'shell' && state.tests.ran) {
        const isError = payload.isError === true;
        if (!isError && !/✗|FAILED|failed|error/i.test(content)) state.tests.passed = true;
      }
      return false;
    }
    case 'turn/end':
      return true;
    default:
      return false;
  }
}

export interface TurnEndPayload {
  turn?: number;
  reason?: { kind?: string; message?: string };
}

export function buildTurnEpisode(
  state: TurnState,
  end: TurnEndPayload,
  context: EpisodeBuildContext,
  endedAtMs = Date.now(),
): EpisodeSeed {
  const signature = signatureOf(state.firstUserText ?? state.sessionId);
  const reasonKind = end.reason?.kind ?? 'complete';
  const status: EpisodeStatus = reasonKind === 'complete' ? 'unverified' : reasonKind === 'error' ? 'error' : 'aborted';

  const outcome = {
    status,
    tests: state.tests.ran ? state.tests : undefined,
    tokens: { ...state.tokens },
    durationMs: Math.max(0, endedAtMs - state.startedAtMs),
    approvals: { ...state.approvals },
    failure: reasonKind === 'complete' ? undefined : end.reason?.message?.slice(0, 300),
  };
  const reward = rewardForOutcome(outcome, { steps: state.steps }, {
    reference: context.referenceFor(signature),
  });

  return {
    episodeId: `ep_${state.sessionId}_${endedAtMs.toString(36)}`,
    kind: 'turn',
    signature,
    sessionId: state.sessionId,
    mode: state.mode,
    task: { brief: state.firstUserText?.slice(0, 200) },
    actions: {
      tools: [...state.tools],
      steps: state.steps,
      filesChanged: [...state.files],
      testCommand: state.testCommand,
    },
    outcome,
    reward: { scalar: reward.scalar, delta: reward.delta, components: reward.components, version: 'r1' },
    evidence: reward.evidence,
    learnable: reward.learnable,
    env: { platform: process.platform, model: state.model },
    ts: new Date(endedAtMs).toISOString(),
  };
}
