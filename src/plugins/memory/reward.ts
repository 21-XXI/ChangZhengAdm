/**
 * 客观奖励：验收 / 测试 / 成本 / 违规。
 *
 * 公式（docs/memory-rl.md §4）：
 *   r = 3·验收通过率 + 1·测试通过 − 成本 − 2·违规
 *   成本 = 0.5·norm(steps/stepsBase) + 0.3·norm(tokens/tokensBase) + 0.2·norm(duration/durationBase)
 *
 * 纪律：
 * 1. hard floor（验收全过、无违规、测试不矛盾）不通过 → 不可学习，只归档；
 * 2. 没有客观证据（既无验收也无测试）→ scalar 为 null，不参与晋升；
 * 3. Δ 需要参考值：同类历史 Episode 的均值，或基线运行，由调用方提供。
 */

import type { EpisodeAcceptance, EpisodeApprovals, EpisodeOutcome, EpisodeReward, EpisodeTests } from './types.ts';

export const REWARD_VERSION = 'r1';

/** 归一化：1.0 以内线性，超过 2 倍成本封顶，避免一条烂账把分数拉到负无穷 */
export function normalizeRatio(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.min(ratio, 2) / 2;
}

export interface CostBaseline {
  steps: number;
  tokens: number;
  durationMs: number;
}

export const DEFAULT_COST_BASELINE: CostBaseline = {
  steps: 50,
  tokens: 64_000,
  durationMs: 120_000,
};

export interface RewardInput {
  acceptance?: EpisodeAcceptance;
  tests?: EpisodeTests;
  approvals?: EpisodeApprovals;
  tokens: { input: number; output: number };
  steps: number;
  durationMs?: number;
  userSignal?: 'up' | 'down' | null;
  costBaseline?: Partial<CostBaseline>;
  /** 参考值（同类历史均值或基线 scalar）；没有就不算 Δ */
  reference?: number | null;
}

export interface RewardResult {
  scalar: number | null;
  delta: number | null;
  components: EpisodeReward['components'];
  hardFloor: boolean;
  learnable: boolean;
  evidence: 'strong' | 'weak';
}

export function computeReward(input: RewardInput): RewardResult {
  const baseline: CostBaseline = { ...DEFAULT_COST_BASELINE, ...(input.costBaseline ?? {}) };
  const tokens = Math.max(0, input.tokens.input) + Math.max(0, input.tokens.output);
  const steps = Math.max(0, input.steps);
  const duration = Math.max(0, input.durationMs ?? baseline.durationMs);
  const rejected = Math.max(0, input.approvals?.rejected ?? 0);

  const cost =
    0.5 * normalizeRatio(baseline.steps > 0 ? steps / baseline.steps : 0) +
    0.3 * normalizeRatio(baseline.tokens > 0 ? tokens / baseline.tokens : 0) +
    0.2 * normalizeRatio(baseline.durationMs > 0 ? duration / baseline.durationMs : 0);

  const hasAcceptance = Boolean(input.acceptance && input.acceptance.total > 0);
  const hasTests = Boolean(input.tests?.ran);
  const evidence: 'strong' | 'weak' = hasAcceptance || hasTests ? 'strong' : 'weak';

  if (evidence === 'weak') {
    return {
      scalar: null,
      delta: null,
      components: { acceptance: 0, test: 0, cost, violations: rejected },
      hardFloor: false,
      learnable: false,
      evidence,
    };
  }

  const acceptanceRate = hasAcceptance
    ? Math.max(0, Math.min(1, (input.acceptance!.passed ?? 0) / input.acceptance!.total))
    : (hasTests && input.tests!.passed ? 1 : 0);
  const testScore = hasTests ? (input.tests!.passed ? 1 : 0) : 0;
  const violations = rejected;

  const scalar = 3 * acceptanceRate + testScore - cost - 2 * violations;
  const hardFloor = acceptanceRate >= 1 && (!hasTests || Boolean(input.tests!.passed)) && violations === 0;
  const delta = typeof input.reference === 'number' ? round(scalar - input.reference) : null;

  return {
    scalar: round(scalar),
    delta,
    components: {
      acceptance: round(3 * acceptanceRate),
      test: round(testScore),
      cost: round(-cost),
      violations,
    },
    hardFloor,
    learnable: hardFloor,
    evidence,
  };
}

/** 从 outcome 里拆出奖励输入：统一入口，避免各处公式漂移 */
export function rewardForOutcome(
  outcome: EpisodeOutcome,
  actions: { steps: number; durationMs?: number },
  options: { reference?: number | null; costBaseline?: Partial<CostBaseline>; userSignal?: 'up' | 'down' | null } = {},
): RewardResult {
  return computeReward({
    acceptance: outcome.acceptance,
    tests: outcome.tests,
    approvals: outcome.approvals,
    tokens: outcome.tokens,
    steps: actions.steps,
    durationMs: actions.durationMs ?? outcome.durationMs,
    userSignal: options.userSignal ?? outcome.userSignal,
    reference: options.reference ?? null,
    costBaseline: options.costBaseline,
  });
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
