/**
 * 策略快照与门控持久化。
 *
 * 布局（<workspace>/.harness/memory 下）：
 *   policies/<policyId>/policy.json   不可变快照
 *   policies/current                  指针（原子 rename + fsync）
 *   gate/<candidateId>.json           候选（原子重写）
 *   gate/gate.jsonl                   审计流（append + fsync）
 *   achievements/<achievementId>.json 成就事件
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { HarnessError } from '../../kernel/ids.ts';
import type {
  Achievement,
  CandidateKind,
  CanaryRecord,
  CanaryThresholds,
  CanaryVerdict,
  GateCandidate,
  GateEvaluation,
  GateThresholds,
  GateTrial,
  Policy,
  PolicyObservation,
  PolicySpec,
} from './policies.ts';
import {
  DEFAULT_CANARY,
  DEFAULT_GATE,
  evaluateCanary,
  evaluateTrials,
  shouldExplore,
  validateSpecPatch,
} from './policies.ts';
import type { ContractResult, ToolArtifact } from './artifacts.ts';

export const BASE_POLICY_ID = 'pol_base';

export interface PolicyStoreOptions {
  /** 记忆根目录 */
  root: string;
  now?: () => Date;
  fsync?: boolean;
  /** 灰度阈值覆盖 */
  canary?: Partial<CanaryThresholds>;
}

export interface CandidateInput {
  kind?: CandidateKind;
  title: string;
  why: string;
  specPatch: unknown;
  evidenceEpisodes?: string[];
  artifact?: ToolArtifact;
  contract?: ContractResult;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export class PolicyStore {
  readonly root: string;
  private readonly now: () => Date;
  private readonly fsync: boolean;
  private readonly canaryThresholds: CanaryThresholds;
  private logFd: number | null = null;
  private canaryCache: CanaryRecord | null | undefined = undefined;
  private readonly assignments = new Map<string, string>();
  private readonly observations: PolicyObservation[] = [];

  constructor(options: PolicyStoreOptions) {
    this.root = options.root;
    this.now = options.now ?? (() => new Date());
    this.fsync = options.fsync ?? true;
    this.canaryThresholds = { ...DEFAULT_CANARY, ...(options.canary ?? {}) };
    mkdirSync(join(this.root, 'policies'), { recursive: true });
    mkdirSync(join(this.root, 'gate'), { recursive: true });
    mkdirSync(join(this.root, 'achievements'), { recursive: true });
    this.loadTracking();
  }

  /* ------------------------------ 策略 ------------------------------ */

  /** 基线：没有 current 指针时的空策略（不落盘） */
  base(): Policy {
    return { policyId: BASE_POLICY_ID, parentId: null, spec: {}, createdAt: '' };
  }

  current(): Policy {
    const file = join(this.root, 'policies', 'current');
    if (!existsSync(file)) return this.base();
    const id = readFileSync(file, 'utf8').trim();
    if (!id || id === BASE_POLICY_ID) return this.base();
    return this.readPolicy(id) ?? this.base();
  }

  list(): Policy[] {
    const dir = join(this.root, 'policies');
    const policies: Policy[] = [];
    for (const name of readdirSync(dir)) {
      if (name === 'current') continue;
      const policy = this.readPolicy(name);
      if (policy) policies.push(policy);
    }
    return policies.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  /** 晋升：追加不可变快照并移动指针 */
  promote(spec: PolicySpec, meta: { candidateId?: string; note?: string } = {}): Policy {
    const policy = this.writePolicySnapshot(spec, meta);
    this.writeAtomic(join(this.root, 'policies', 'current'), `${policy.policyId}\n`);
    this.log({ type: 'promoted', policyId: policy.policyId, candidateId: meta.candidateId, from: policy.parentId, ts: policy.createdAt });
    return policy;
  }

  /** 只写快照、不动指针（灰度用） */
  private writePolicySnapshot(spec: PolicySpec, meta: { candidateId?: string; note?: string } = {}): Policy {
    const current = this.current();
    const createdAt = this.now().toISOString();
    const policy: Policy = {
      policyId: `pol_${Date.now().toString(36)}_${sha256(JSON.stringify(spec)).slice(0, 6)}`,
      parentId: current.policyId,
      spec,
      createdAt,
      note: meta.note,
      candidateId: meta.candidateId,
    };
    this.writeJson(join(this.root, 'policies', policy.policyId, 'policy.json'), policy);
    return policy;
  }

  /** 回滚：指针回到父策略（父不存在则回基线） */
  rollback(by?: string): Policy {
    const current = this.current();
    if (current.policyId === BASE_POLICY_ID) {
      throw new HarnessError('GATE_NOTHING_TO_ROLLBACK', '当前已经是基线策略，没有可回滚的快照');
    }
    const parent = current.parentId ? (this.readPolicy(current.parentId) ?? this.base()) : this.base();
    this.writeAtomic(join(this.root, 'policies', 'current'), `${parent.policyId}\n`);
    this.log({ type: 'rolled-back', policyId: parent.policyId, from: current.policyId, by, ts: this.now().toISOString() });
    return parent;
  }

  /* ------------------------------ 灰度与 bandit ------------------------------ */

  canary(): CanaryRecord | null {
    if (this.canaryCache === undefined) {
      const file = join(this.root, 'policies', 'canary.json');
      try {
        this.canaryCache = JSON.parse(readFileSync(file, 'utf8')) as CanaryRecord;
      } catch {
        this.canaryCache = null;
      }
    }
    return this.canaryCache;
  }

  /** 灰度批准：写快照、不动 current 指针，按 ratio 分流新会话 */
  approveCanary(
    candidateId: string,
    approvedBy = 'user',
    ratio = 0.2,
  ): { candidate: GateCandidate; policy: Policy; canary: CanaryRecord } {
    const candidate = this.requireCandidate(candidateId);
    if (this.canary()) throw new HarnessError('CANARY_ACTIVE', '已有灰度在进行，先转正或回滚');
    if (candidate.status === 'rejected') throw new HarnessError('GATE_REJECTED', '这个候选已被拒绝');
    if (candidate.status === 'promoted') throw new HarnessError('GATE_ALREADY_PROMOTED', '这个候选已经晋升过');
    const evaluation = candidate.evaluation;
    if (!evaluation) throw new HarnessError('GATE_NOT_EVALUATED', '先评测再灰度');
    if (!evaluation.pass) throw new HarnessError('GATE_NOT_PASSED', `评测未通过：${evaluation.reasons.join('；')}`);

    const clamped = Math.min(0.5, Math.max(0.05, ratio));
    const stable = this.current();
    const policy = this.writePolicySnapshot(candidate.specPatch, { candidateId, note: `灰度：${candidate.title}` });
    const record: CanaryRecord = {
      policyId: policy.policyId,
      stablePolicyId: stable.policyId,
      ratio: clamped,
      startedAt: this.now().toISOString(),
      candidateId,
    };
    this.saveCanary(record);
    const promoted: GateCandidate = {
      ...candidate,
      status: 'promoted',
      decidedAt: this.now().toISOString(),
      decidedBy: approvedBy,
    };
    this.saveCandidate(promoted);
    this.log({ type: 'canary-started', candidateId, policyId: policy.policyId, stablePolicyId: stable.policyId, ratio: clamped, ts: record.startedAt });
    return { candidate: promoted, policy, canary: record };
  }

  /** 灰度转正：指针指向灰度策略，写成就 */
  promoteCanary(by = 'user'): { policy: Policy; achievement: Achievement | null } {
    const record = this.canary();
    if (!record) throw new HarnessError('CANARY_NONE', '当前没有灰度可转正');
    const policy = this.readPolicy(record.policyId);
    if (!policy) throw new HarnessError('CANARY_MISSING_POLICY', `灰度策略快照不存在：${record.policyId}`);
    this.writeAtomic(join(this.root, 'policies', 'current'), `${policy.policyId}\n`);
    const candidate = record.candidateId ? this.getCandidate(record.candidateId) : null;
    const achievement = candidate?.evaluation
      ? this.writeAchievement(candidate, candidate.evaluation, record.stablePolicyId, policy.policyId, by)
      : null;
    this.saveCanary(null);
    this.log({ type: 'canary-promoted', policyId: policy.policyId, from: record.stablePolicyId, by, ts: this.now().toISOString() });
    return { policy, achievement };
  }

  /** 灰度回滚：保持原指针，丢弃灰度 */
  rollbackCanary(by = 'user', reason = 'manual'): { rolledBack: CanaryRecord | null } {
    const record = this.canary();
    if (!record) return { rolledBack: null };
    this.saveCanary(null);
    this.log({ type: 'canary-rolled-back', policyId: record.policyId, stablePolicyId: record.stablePolicyId, by, reason, ts: this.now().toISOString() });
    return { rolledBack: record };
  }

  /** 按 ε-greedy 为新会话选策略，并记录归属 */
  selectPolicy(sessionId: string): { policy: Policy; explored: boolean } {
    const record = this.canary();
    if (record && shouldExplore(sessionId, record.ratio)) {
      const policy = this.readPolicy(record.policyId);
      if (policy) {
        this.recordAssignment(sessionId, policy.policyId);
        return { policy, explored: true };
      }
    }
    const policy = this.current();
    this.recordAssignment(sessionId, policy.policyId);
    return { policy, explored: false };
  }

  /** 把 Episode 的结果记到它所在会话的策略上；灰度有足够样本就自动转正/回滚 */
  observeEpisode(episode: { sessionId?: string; episodeId: string; reward: { scalar: number | null }; learnable: boolean; outcome: { status: string } }): CanaryVerdict | null {
    if (!episode.sessionId) return null;
    const policyId = this.assignments.get(episode.sessionId);
    if (!policyId) return null;
    if (typeof episode.reward.scalar !== 'number') return null;
    const observation: PolicyObservation = {
      policyId,
      episodeId: episode.episodeId,
      reward: episode.reward.scalar,
      hardFloor: episode.learnable,
      ts: this.now().toISOString(),
    };
    this.observations.push(observation);
    this.appendLine(join(this.root, 'policies', 'observations.jsonl'), observation);

    const record = this.canary();
    if (!record) return null;
    const canary = this.observations.filter((item) => item.policyId === record.policyId);
    const stable = this.observations.filter((item) => item.policyId === record.stablePolicyId);
    const verdict = evaluateCanary(canary, stable, this.canaryThresholds, this.now());
    this.saveCanary({ ...record, lastVerdict: verdict });
    if (verdict.state === 'rollback') {
      this.rollbackCanary('auto', verdict.reasons.join('；'));
    } else if (verdict.state === 'promote') {
      this.promoteCanary('auto');
    }
    return verdict;
  }

  private recordAssignment(sessionId: string, policyId: string): void {
    // 同一会话可能被多处查询（系统提示词、runner、UI）；归属只记一次
    if (this.assignments.get(sessionId) === policyId) return;
    this.assignments.set(sessionId, policyId);
    this.appendLine(join(this.root, 'policies', 'assignments.jsonl'), {
      sessionId,
      policyId,
      ts: this.now().toISOString(),
    });
  }

  private saveCanary(record: CanaryRecord | null): void {
    this.canaryCache = record;
    if (record === null) {
      const file = join(this.root, 'policies', 'canary.json');
      if (existsSync(file)) {
        try {
          // 归档到 history，保留证据
          const old = readFileSync(file, 'utf8');
          this.appendLine(join(this.root, 'policies', 'canary-history.jsonl'), JSON.parse(old) as Record<string, unknown>);
        } catch {
          // 坏文件忽略
        }
        try {
          rmSync(file, { force: true });
        } catch {
          // 删不掉就留一份空态：后面 canary() 读到坏文件会当 null
        }
      }
      return;
    }
    this.writeJson(join(this.root, 'policies', 'canary.json'), record);
  }

  private appendLine(file: string, value: unknown): void {
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(value)}\n`);
      if (this.fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private loadTracking(): void {
    try {
      const lines = readFileSync(join(this.root, 'policies', 'assignments.jsonl'), 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as { sessionId?: string; policyId?: string };
          if (record.sessionId && record.policyId) this.assignments.set(record.sessionId, record.policyId);
        } catch {
          // 跳过坏行
        }
      }
    } catch {
      // 没有归属记录
    }
    try {
      const lines = readFileSync(join(this.root, 'policies', 'observations.jsonl'), 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          this.observations.push(JSON.parse(line) as PolicyObservation);
        } catch {
          // 跳过坏行
        }
      }
    } catch {
      // 没有观测记录
    }
  }

  /* ------------------------------ 候选 ------------------------------ */

  candidates(): GateCandidate[] {
    const dir = join(this.root, 'gate');
    const out: GateCandidate[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as GateCandidate);
      } catch {
        // 坏文件跳过：门控不能因为一条坏候选停摆
      }
    }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  }

  getCandidate(candidateId: string): GateCandidate | null {
    const file = join(this.root, 'gate', `${candidateId}.json`);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as GateCandidate;
    } catch {
      return null;
    }
  }

  createCandidate(input: CandidateInput): GateCandidate {
    const title = (input.title ?? '').trim();
    const why = (input.why ?? '').trim();
    if (!title) throw new HarnessError('GATE_INVALID', '候选必须有标题');
    if (!why) throw new HarnessError('GATE_INVALID', '候选必须写明为什么（why）');
    let specPatch: PolicySpec;
    const isTool = input.kind === 'tool-plugin';
    if (isTool && !input.artifact) {
      throw new HarnessError('GATE_INVALID', 'tool-plugin 候选必须带 artifact');
    }
    if (!isTool && !input.specPatch) {
      throw new HarnessError('GATE_INVALID', '候选必须带 specPatch');
    }
    try {
      specPatch = validateSpecPatch(input.specPatch ?? {}, { allowEmpty: isTool });
    } catch (error) {
      throw new HarnessError('GATE_INVALID', error instanceof Error ? error.message : String(error));
    }
    const createdAt = this.now().toISOString();
    const candidate: GateCandidate = {
      candidateId: `cand_${Date.now().toString(36)}_${sha256(title + why).slice(0, 4)}`,
      kind: input.kind ?? 'prompt',
      title,
      why,
      specPatch,
      artifact: input.artifact,
      contract: input.contract,
      status: 'draft',
      evidenceEpisodes: input.evidenceEpisodes,
      createdAt,
    };
    this.saveCandidate(candidate);
    this.log({ type: 'created', candidateId: candidate.candidateId, ts: createdAt });
    return candidate;
  }

  evaluate(
    candidateId: string,
    trials: GateTrial[],
    thresholds: GateThresholds = DEFAULT_GATE,
  ): GateCandidate {
    const candidate = this.requireCandidate(candidateId);
    if (!Array.isArray(trials) || trials.length === 0) {
      throw new HarnessError('GATE_INVALID', '评测需要 trials 数组（每项含 current / candidate 的 reward、hardFloor、cost）');
    }
    for (const [index, trial] of trials.entries()) {
      if (!trial || typeof trial !== 'object' || !trial.current || !trial.candidate) {
        throw new HarnessError('GATE_INVALID', `trials[${index}] 缺少 current / candidate`);
      }
      for (const side of [trial.current, trial.candidate]) {
        if (typeof side.reward !== 'number' || Number.isNaN(side.reward)) {
          throw new HarnessError('GATE_INVALID', `trials[${index}] 的 reward 必须是数字`);
        }
        if (typeof side.hardFloor !== 'boolean') {
          throw new HarnessError('GATE_INVALID', `trials[${index}] 的 hardFloor 必须是布尔`);
        }
      }
    }

    const evaluation: GateEvaluation = evaluateTrials(trials, thresholds, this.now());
    const next: GateCandidate = { ...candidate, status: 'evaluated', evaluation };
    this.saveCandidate(next);
    this.log({
      type: 'evaluated',
      candidateId,
      pass: evaluation.pass,
      n: evaluation.n,
      winRate: evaluation.winRate,
      bootLB: evaluation.bootLB,
      ts: evaluation.evaluatedAt,
    });
    return next;
  }

  /** 批准并晋升：必须已有通过的评测 */
  approve(candidateId: string, approvedBy = 'user'): { candidate: GateCandidate; policy: Policy; achievement: Achievement } {
    const candidate = this.requireCandidate(candidateId);
    if (candidate.status === 'promoted') throw new HarnessError('GATE_ALREADY_PROMOTED', '这个候选已经晋升过');
    if (candidate.status === 'rejected') throw new HarnessError('GATE_REJECTED', '这个候选已被拒绝，不能直接批准');
    const evaluation = candidate.evaluation;
    if (!evaluation) throw new HarnessError('GATE_NOT_EVALUATED', '先评测再批准');
    if (!evaluation.pass) throw new HarnessError('GATE_NOT_PASSED', `评测未通过：${evaluation.reasons.join('；')}`);

    const current = this.current();
    const policy = this.promote(candidate.specPatch, { candidateId, note: candidate.title });
    const decidedAt = this.now().toISOString();
    const promoted: GateCandidate = {
      ...candidate,
      status: 'promoted',
      decidedAt,
      decidedBy: approvedBy,
    };
    this.saveCandidate(promoted);
    const achievement = this.writeAchievement(candidate, evaluation, current.policyId, policy.policyId, approvedBy);
    this.log({
      type: 'approved',
      candidateId,
      policyId: policy.policyId,
      from: current.policyId,
      by: approvedBy,
      ts: decidedAt,
    });
    return { candidate: promoted, policy, achievement };
  }

  reject(candidateId: string, reason: string, by = 'user'): GateCandidate {
    const candidate = this.requireCandidate(candidateId);
    if (candidate.status === 'promoted') throw new HarnessError('GATE_ALREADY_PROMOTED', '已晋升的候选不能拒绝，请回滚策略');
    const next: GateCandidate = {
      ...candidate,
      status: 'rejected',
      reason: reason || '未说明',
      decidedAt: this.now().toISOString(),
      decidedBy: by,
    };
    this.saveCandidate(next);
    this.log({ type: 'rejected', candidateId, reason: next.reason, by, ts: next.decidedAt! });
    return next;
  }

  achievements(): Achievement[] {
    const dir = join(this.root, 'achievements');
    const out: Achievement[] = [];
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as Achievement);
      } catch {
        // 坏文件跳过
      }
    }
    return out.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  }

  /* ------------------------------ 内部 ------------------------------ */

  private requireCandidate(candidateId: string): GateCandidate {
    const candidate = this.getCandidate(candidateId);
    if (!candidate) throw new HarnessError('GATE_CANDIDATE_NOT_FOUND', `找不到候选：${candidateId}`);
    return candidate;
  }

  private readPolicy(policyId: string): Policy | null {
    if (policyId === BASE_POLICY_ID) return this.base();
    const file = join(this.root, 'policies', policyId, 'policy.json');
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Policy;
    } catch {
      return null;
    }
  }

  private writeAchievement(
    candidate: GateCandidate,
    evaluation: GateEvaluation,
    from: string,
    to: string,
    approvedBy: string,
  ): Achievement {
    const ts = this.now().toISOString();
    const achievement: Achievement = {
      achievementId: `ach_${Date.now().toString(36)}_${sha256(candidate.candidateId).slice(0, 4)}`,
      candidateId: candidate.candidateId,
      title: candidate.title,
      lesson: candidate.why,
      evidence: {
        n: evaluation.n,
        delta: round(evaluation.meanDelta, 3),
        winRate: evaluation.winRate,
        bootLB: evaluation.bootLB,
        hardFloorRegressions: evaluation.hardFloorRegressions,
        costRegression: evaluation.costRegression,
      },
      policy: { from, to },
      installedPlugin: candidate.artifact?.pluginId,
      approvedBy,
      ts,
    };
    this.writeJson(join(this.root, 'achievements', `${achievement.achievementId}.json`), achievement);
    return achievement;
  }

  private saveCandidate(candidate: GateCandidate): void {
    this.writeJson(join(this.root, 'gate', `${candidate.candidateId}.json`), candidate);
  }

  private writeJson(file: string, value: unknown): void {
    mkdirSync(dirname(file), { recursive: true });
    this.writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }

  /** 写临时文件 → fsync → rename → fsync 目录（Windows 上目录 fsync 忽略失败） */
  private writeAtomic(file: string, text: string): void {
    const tmp = `${file}.tmp`;
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, text);
      if (this.fsync) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, file);
        break;
      } catch (error) {
        // Windows 上杀软/索引器可能短暂占用目标文件，重试几次
        const code = (error as NodeJS.ErrnoException).code;
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          continue;
        }
        throw error;
      }
    }
    if (this.fsync) {
      try {
        const dirFd = openSync(dirname(file), 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
      } catch {
        // Windows 不允许对目录 fsync：rename 已经是原子的
      }
    }
  }

  private log(event: Record<string, unknown>): void {
    const file = join(this.root, 'gate', 'gate.jsonl');
    if (this.logFd === null) this.logFd = openSync(file, 'a');
    writeSync(this.logFd, `${JSON.stringify(event)}\n`);
    if (this.fsync) fsyncSync(this.logFd);
  }

  close(): void {
    if (this.logFd === null) return;
    try {
      if (this.fsync) fsyncSync(this.logFd);
      closeSync(this.logFd);
    } catch {
      // 已关闭
    }
    this.logFd = null;
  }
}
