/**
 * 记忆与门控：类型。
 *
 * 对外只暴露结构化记录，原始对话不进记忆库；具体格式见 docs/memory-rl.md。
 */

export type EvidenceStrength = 'strong' | 'weak';

export type EpisodeKind = 'turn' | 'node' | 'baseline';

export type EpisodeStatus = 'passed' | 'failed' | 'unverified' | 'blocked' | 'aborted' | 'error';

export interface EpisodeAcceptance {
  total: number;
  passed: number;
}

export interface EpisodeTests {
  ran: boolean;
  passed: boolean;
}

export interface EpisodeApprovals {
  asked: number;
  rejected: number;
}

export interface EpisodeOutcome {
  status: EpisodeStatus;
  /** 验收结果；没有验收时省略 */
  acceptance?: EpisodeAcceptance;
  /** 项目自带测试是否跑过 / 是否通过 */
  tests?: EpisodeTests;
  tokens: { input: number; output: number };
  durationMs?: number;
  approvals?: EpisodeApprovals;
  /** 失败原因（验收未过时的摘要），Lesson 抽取要用 */
  failure?: string;
  /** 用户显式反馈：只在弱证据 Episode 上做 tie-breaker */
  userSignal?: 'up' | 'down' | null;
}

export interface EpisodeActions {
  tools: string[];
  steps: number;
  retries?: number;
  filesChanged?: string[];
  /** 触发测试的命令（从 shell 参数里认出来的那条） */
  testCommand?: string;
}

export interface EpisodeRewardComponents {
  acceptance: number;
  test: number;
  cost: number;
  violations: number;
}

export interface EpisodeReward {
  /** 没有客观证据时为 null：弱证据 Episode 不参与晋升 */
  scalar: number | null;
  /** 相对参考值（同类历史 Episode / 基线）的差；没有参考时为 null */
  delta: number | null;
  components: EpisodeRewardComponents;
  /** 奖励公式版本：换公式必须改版本，否则历史不可比 */
  version: string;
}

export interface Episode {
  episodeId: string;
  kind: EpisodeKind;
  /** 任务指纹：brief 或首条用户消息的 hash，用于找可比的历史 Episode */
  signature: string;
  sessionId?: string;
  runId?: string;
  nodeId?: string;
  mode?: string;
  task?: { brief?: string };
  actions: EpisodeActions;
  outcome: EpisodeOutcome;
  reward: EpisodeReward;
  evidence: EvidenceStrength;
  /** hard floor 不过、或没有客观证据时为 false */
  learnable: boolean;
  env?: { platform?: string; model?: string; sandbox?: string };
  ts: string;
  /** 写入时由 MemoryStore 计算 */
  prevHash?: string;
  /** 写入时由 MemoryStore 计算 */
  hash?: string;
}

/** 调用方构造的 Episode：哈希链字段由 store 补 */
export type EpisodeSeed = Omit<Episode, 'hash' | 'prevHash'>;

export interface MemorySummary {
  total: number;
  strong: number;
  weak: number;
  learnable: number;
  /** 有 scalar 的 Episode 的均值 */
  meanReward: number | null;
  /** 最近若干条的 Δr 均值 */
  recentDelta: number | null;
  corrupted: boolean;
  segments: string[];
  lastHash: string | null;
}

export interface EpisodeFilter {
  sessionId?: string;
  runId?: string;
  kind?: EpisodeKind;
  learnable?: boolean;
  limit?: number;
}

/* -------------------------------- Lesson -------------------------------- */

export type LessonKind = 'constraint' | 'recipe' | 'failure' | 'tool-usage' | 'env-fact' | 'acceptance';

export interface LessonSeed {
  kind: LessonKind;
  text: string;
  /** 任务指纹：'*' 表示通用 */
  signature: string;
  /** 适用的文件 glob；空数组 = 不限 */
  appliesTo: string[];
  confidence: number;
  ttlDays: number;
  sourceEpisodes: string[];
}

export interface Lesson extends LessonSeed {
  lessonId: string;
  support: number;
  contradict: number;
  /** 最新修订时间 */
  ts: string;
  /** 墓碑：遗忘只追加，不物理删 */
  deleted?: boolean;
  /** 写入时由 LessonStore 计算 */
  prevHash?: string;
  hash?: string;
}

export type LessonRecord = Omit<Lesson, 'hash'>;

