/**
 * 策略与门控：纯类型 + 纯函数（不碰文件）。
 *
 * 纪律：
 * 1. 策略是不可变快照：晋升 = 追加一个新快照并移动指针；
 * 2. 候选必须带结构化 diff 与理由；
 * 3. 晋升闸用统计规则判定（样本量、胜率、bootstrap 下界、硬伤回归、成本回归），
 *    再叠加人工批准——不存在“自动默默改自己”的路径。
 */

import type { ContractResult, ToolArtifact } from './artifacts.ts';

export interface PromptAddition {
  name: string;
  text: string;
  order?: number;
}

/** 门控能改的面（P2：提示词段 + 每模式 agent 配置；工具插件留给 P3） */
export interface PolicySpec {
  promptSections?: PromptAddition[];
  /** 模式 → agent 配置的浅合并补丁（嵌套对象合并一层） */
  agentPatches?: Record<string, Record<string, unknown>>;
  notes?: string;
}

export interface Policy {
  policyId: string;
  parentId: string | null;
  spec: PolicySpec;
  createdAt: string;
  note?: string;
  candidateId?: string;
}

export type CandidateKind = 'prompt' | 'agent' | 'tools' | 'tool-plugin';

export type CandidateStatus = 'draft' | 'evaluated' | 'approved' | 'rejected' | 'promoted';

export interface TrialMeasure {
  reward: number;
  hardFloor: boolean;
  /** 成本项（越小越好）；缺省 0 */
  cost: number;
}

export interface GateTrial {
  id?: string;
  current: TrialMeasure;
  candidate: TrialMeasure;
}

export interface GateThresholds {
  minSamples: number;
  minWinRate: number;
  minBootLB: number;
  maxCostRegression: number;
}

/** 文档默认值（docs/memory-rl.md §5） */
export const DEFAULT_GATE: GateThresholds = {
  minSamples: 20,
  minWinRate: 0.6,
  minBootLB: 0,
  maxCostRegression: 0.15,
};

export interface GateEvaluation {
  n: number;
  winRate: number;
  meanDelta: number;
  bootLB: number;
  hardFloorRegressions: number;
  costRegression: number;
  currentMean: number;
  candidateMean: number;
  pass: boolean;
  reasons: string[];
  evaluatedAt: string;
}

export interface GateCandidate {
  candidateId: string;
  kind: CandidateKind;
  title: string;
  why: string;
  specPatch: PolicySpec;
  /** kind=tool-plugin 时：生成物 + 契约测试结果 */
  artifact?: ToolArtifact;
  contract?: ContractResult;
  status: CandidateStatus;
  evidenceEpisodes?: string[];
  evaluation?: GateEvaluation;
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
}

export interface Achievement {
  achievementId: string;
  candidateId: string;
  title: string;
  lesson: string;
  evidence: {
    n: number;
    delta: number;
    winRate: number;
    bootLB: number;
    hardFloorRegressions: number;
    costRegression: number;
  };
  policy: { from: string | null; to: string };
  /** 这一条晋升同时安装的工具插件（如果有） */
  installedPlugin?: string;
  approvedBy?: string;
  ts: string;
}

/* ------------------------------- 门控数学 ------------------------------- */

export function evaluateTrials(
  trials: GateTrial[],
  thresholds: GateThresholds = DEFAULT_GATE,
  now: Date = new Date(),
): GateEvaluation {
  const n = trials.length;
  const deltas = trials.map((trial) => trial.candidate.reward - trial.current.reward);
  const currentMean = mean(trials.map((trial) => trial.current.reward));
  const candidateMean = mean(trials.map((trial) => trial.candidate.reward));
  const meanDelta = mean(deltas);
  const winRate = n === 0 ? 0 : deltas.filter((delta) => delta > 0).length / n;
  const hardFloorRegressions = trials.filter((trial) => trial.current.hardFloor && !trial.candidate.hardFloor).length;
  const currentCost = mean(trials.map((trial) => trial.current.cost));
  const candidateCost = mean(trials.map((trial) => trial.candidate.cost));
  const costRegression = currentCost <= 0 ? 0 : (candidateCost - currentCost) / currentCost;
  const bootLB = bootstrapLowerBound(deltas);

  const reasons: string[] = [];
  if (n < thresholds.minSamples) reasons.push(`样本不足：${n} < ${thresholds.minSamples}`);
  if (winRate < thresholds.minWinRate) reasons.push(`胜率偏低：${winRate.toFixed(2)} < ${thresholds.minWinRate}`);
  if (bootLB <= thresholds.minBootLB) reasons.push(`Δr 的 bootstrap 下界没有超过 ${thresholds.minBootLB}`);
  if (hardFloorRegressions > 0) reasons.push(`硬伤回归：${hardFloorRegressions} 个样本从可学习变成不可学习`);
  if (costRegression > thresholds.maxCostRegression) reasons.push(`成本回归：+${(costRegression * 100).toFixed(1)}% > ${(thresholds.maxCostRegression * 100).toFixed(0)}%`);

  return {
    n,
    winRate: round(winRate, 3),
    meanDelta: round(meanDelta, 3),
    bootLB: round(bootLB, 3),
    hardFloorRegressions,
    costRegression: round(costRegression, 4),
    currentMean: round(currentMean, 3),
    candidateMean: round(candidateMean, 3),
    pass: reasons.length === 0,
    reasons,
    evaluatedAt: now.toISOString(),
  };
}

/**
 * 确定性 percentile bootstrap：固定种子，测试与线上同一份结果。
 * 样本很少时也给出下界（而不是 NaN），由 minSamples 规则负责拒绝。
 */
export function bootstrapLowerBound(deltas: number[], rounds = 1000, seed = 0x9e3779b9): number {
  if (deltas.length === 0) return 0;
  let state = seed >>> 0;
  const next = (): number => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
  const means: number[] = [];
  for (let round = 0; round < rounds; round++) {
    let sum = 0;
    for (let index = 0; index < deltas.length; index++) {
      sum += deltas[Math.floor(next() * deltas.length)];
    }
    means.push(sum / deltas.length);
  }
  means.sort((a, b) => a - b);
  return means[Math.floor(rounds * 0.05)] ?? 0;
}

/* ------------------------------- 灰度与 bandit ------------------------------- */

export interface CanaryRecord {
  policyId: string;
  stablePolicyId: string;
  /** 探索比例（ε）：新策略接多少比例的会话 */
  ratio: number;
  startedAt: string;
  candidateId?: string;
  lastVerdict?: CanaryVerdict;
}

export interface PolicyObservation {
  policyId: string;
  episodeId: string;
  reward: number;
  hardFloor: boolean;
  ts: string;
}

export type CanaryState = 'warmup' | 'keep' | 'promote' | 'rollback';

export interface CanaryVerdict {
  state: CanaryState;
  n: number;
  stableN: number;
  canaryMean: number;
  stableMean: number;
  meanDelta: number;
  bootLB: number;
  hardFloorRegression: number;
  reasons: string[];
  evaluatedAt: string;
}

export interface CanaryThresholds {
  minSamples: number;
  promoteSamples: number;
  rollbackLB: number;
  promoteLB: number;
  maxHardFloorRegression: number;
}

export const DEFAULT_CANARY: CanaryThresholds = {
  minSamples: 10,
  promoteSamples: 20,
  rollbackLB: -0.1,
  promoteLB: 0,
  maxHardFloorRegression: 0.25,
};

/** 确定性探索判定：同一 sessionId 永远落在同一侧，比例近似 ε（带 avalanche 混合） */
export function shouldExplore(sessionId: string, epsilon: number): boolean {
  if (epsilon <= 0) return false;
  if (epsilon >= 1) return true;
  let hash = 0;
  for (const char of sessionId) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d) >>> 0;
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b) >>> 0;
  hash ^= hash >>> 16;
  const bucket = hash >>> 0;
  return bucket / 0x1_0000_0000 < epsilon;
}

/**
 * 灰度裁决：用 canary/stable 两组的 scalar 与 hardFloor 率做判断。
 * 没有样本 → warmup；变差 → rollback；够样本且变好 → promote；其余 keep。
 */
export function evaluateCanary(
  canary: PolicyObservation[],
  stable: PolicyObservation[],
  thresholds: CanaryThresholds = DEFAULT_CANARY,
  now: Date = new Date(),
): CanaryVerdict {
  const n = canary.length;
  const stableN = stable.length;
  const canaryRewards = canary.map((item) => item.reward);
  const stableRewards = stable.map((item) => item.reward);
  const canaryMean = mean(canaryRewards);
  const stableMean = mean(stableRewards);
  const meanDelta = canaryMean - stableMean;
  const bootLB = bootstrapDiffLowerBound(canaryRewards, stableRewards);
  const canaryHard = canary.filter((item) => !item.hardFloor).length / Math.max(1, n);
  const stableHard = stable.filter((item) => !item.hardFloor).length / Math.max(1, stableN);
  const hardFloorRegression = round(canaryHard - stableHard, 3);

  if (n < thresholds.minSamples) {
    return {
      state: 'warmup',
      n,
      stableN,
      canaryMean: round(canaryMean, 3),
      stableMean: round(stableMean, 3),
      meanDelta: round(meanDelta, 3),
      bootLB: round(bootLB, 3),
      hardFloorRegression,
      reasons: [`样本不足：${n} < ${thresholds.minSamples}`],
      evaluatedAt: now.toISOString(),
    };
  }

  const reasons: string[] = [];
  const rollback = bootLB < thresholds.rollbackLB || hardFloorRegression > thresholds.maxHardFloorRegression;
  if (bootLB < thresholds.rollbackLB) reasons.push(`Δr 下界 ${bootLB.toFixed(3)} < ${thresholds.rollbackLB}`);
  if (hardFloorRegression > thresholds.maxHardFloorRegression) reasons.push(`硬伤率上升 ${hardFloorRegression}`);
  if (rollback) {
    return {
      state: 'rollback',
      n,
      stableN,
      canaryMean: round(canaryMean, 3),
      stableMean: round(stableMean, 3),
      meanDelta: round(meanDelta, 3),
      bootLB: round(bootLB, 3),
      hardFloorRegression,
      reasons,
      evaluatedAt: now.toISOString(),
    };
  }

  if (n >= thresholds.promoteSamples && bootLB > thresholds.promoteLB) {
    return {
      state: 'promote',
      n,
      stableN,
      canaryMean: round(canaryMean, 3),
      stableMean: round(stableMean, 3),
      meanDelta: round(meanDelta, 3),
      bootLB: round(bootLB, 3),
      hardFloorRegression,
      reasons: ['样本足够且 Δr 下界为正'],
      evaluatedAt: now.toISOString(),
    };
  }

  return {
    state: 'keep',
    n,
    stableN,
    canaryMean: round(canaryMean, 3),
    stableMean: round(stableMean, 3),
    meanDelta: round(meanDelta, 3),
    bootLB: round(bootLB, 3),
    hardFloorRegression,
    reasons: ['继续观察'],
    evaluatedAt: now.toISOString(),
  };
}

/** 两组均值的 percentile bootstrap 下界（确定性种子） */
export function bootstrapDiffLowerBound(
  canary: number[],
  stable: number[],
  rounds = 1000,
  seed = 0x85ebca6b,
): number {
  if (canary.length === 0 || stable.length === 0) return 0;
  let state = seed >>> 0;
  const next = (): number => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
  const diffs: number[] = [];
  for (let round = 0; round < rounds; round++) {
    let canarySum = 0;
    for (let index = 0; index < canary.length; index++) canarySum += canary[Math.floor(next() * canary.length)];
    let stableSum = 0;
    for (let index = 0; index < stable.length; index++) stableSum += stable[Math.floor(next() * stable.length)];
    diffs.push(canarySum / canary.length - stableSum / stable.length);
  }
  diffs.sort((a, b) => a - b);
  return diffs[Math.floor(rounds * 0.05)] ?? 0;
}

/* ------------------------------ 应用策略 ------------------------------ */

const MERGE_ONE_LEVEL = new Set(['model', 'scope', 'context', 'compaction', 'tools', 'budget']);

/**
 * 把策略里的 agent 补丁浅合并到 profile。
 * 嵌套对象（model/scope/context/compaction/tools/budget）只合并一层，其余直接覆盖。
 */
export function applyAgentPatch<T extends Record<string, unknown>>(profile: T, patch?: Record<string, unknown>): T {
  if (!patch || Object.keys(patch).length === 0) return profile;
  const next: Record<string, unknown> = { ...profile };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (MERGE_ONE_LEVEL.has(key) && value && typeof value === 'object' && !Array.isArray(value)) {
      const base = (profile[key] ?? {}) as Record<string, unknown>;
      next[key] = { ...base, ...(value as Record<string, unknown>) };
    } else {
      next[key] = value;
    }
  }
  return next as T;
}

/** 校验候选补丁：结构性检查（不是内容审查） */
export function validateSpecPatch(input: unknown, options: { allowEmpty?: boolean } = {}): PolicySpec {
  const raw = input as PolicySpec | undefined;
  if (!raw || typeof raw !== 'object') throw new Error('specPatch 必须是对象');
  const spec: PolicySpec = {};
  if (raw.promptSections !== undefined) {
    if (!Array.isArray(raw.promptSections)) throw new Error('promptSections 必须是数组');
    spec.promptSections = raw.promptSections.map((section, index) => {
      const item = section as PromptAddition;
      if (!item || typeof item.text !== 'string' || item.text.trim().length === 0) {
        throw new Error(`promptSections[${index}].text 不能为空`);
      }
      if (typeof item.name !== 'string' || !/^[a-z][a-z0-9._-]*$/i.test(item.name)) {
        throw new Error(`promptSections[${index}].name 不合法`);
      }
      return {
        name: item.name,
        text: item.text,
        order: typeof item.order === 'number' ? item.order : 90,
      };
    });
  }
  if (raw.agentPatches !== undefined) {
    if (!raw.agentPatches || typeof raw.agentPatches !== 'object' || Array.isArray(raw.agentPatches)) {
      throw new Error('agentPatches 必须是 模式 → 补丁 的对象');
    }
    spec.agentPatches = {};
    for (const [mode, patch] of Object.entries(raw.agentPatches)) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error(`agentPatches.${mode} 必须是对象`);
      spec.agentPatches[mode] = patch as Record<string, unknown>;
    }
  }
  if (typeof raw.notes === 'string') spec.notes = raw.notes;
  if (!options.allowEmpty && !spec.promptSections?.length && !Object.keys(spec.agentPatches ?? {}).length && !spec.notes) {
    throw new Error('候选补丁为空：至少要改 prompt 段、agent 配置或备注');
  }
  return spec;
}

function mean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
