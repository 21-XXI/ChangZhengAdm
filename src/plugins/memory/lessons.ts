/**
 * Lesson 抽取与打分。
 *
 * 两条路径：
 * 1. 规则：从 Episode 的客观事实（测试命令/验收失败/改动文件/审批拒绝）直接生成；
 * 2. 模型：把紧凑 Episode 交给主模型提炼（配置 extract=llm/auto 时；
 *    没有 key 或解析失败就退回规则，绝不阻塞）。
 *
 * 打分 = 置信度 × 时效 × 支持度 × 查询相关度 × 签名匹配。
 */

import { dirname } from 'node:path';
import type { Episode, Lesson, LessonKind, LessonSeed } from './types.ts';
import { signatureOf } from './episode.ts';

export const DEFAULT_TTL_DAYS = 120;

const MAX_TEXT = 180;

export interface ExtractOptions {
  /** 通用经验（不绑定某个任务签名） */
  universalSignature?: string;
}

/** 规则抽取：确定性、可测试、离线可用 */
export function extractLessonsFromEpisode(episode: Episode, options: ExtractOptions = {}): LessonSeed[] {
  const universal = options.universalSignature ?? '*';
  const appliesTo = appliesToFromFiles(episode.actions.filesChanged ?? []);
  const source = [episode.episodeId];
  const base = {
    signature: episode.signature,
    appliesTo,
    ttlDays: DEFAULT_TTL_DAYS,
    sourceEpisodes: source,
  };
  const out: LessonSeed[] = [];

  const tests = episode.outcome.tests;
  const command = episode.actions.testCommand;

  if (tests?.ran && tests.passed) {
    out.push({
      ...base,
      kind: 'recipe',
      text: squeeze(command
        ? `同类任务用 \`${command}\` 验证；改完先跑它再收尾。`
        : '这个任务的测试通过了；同类任务改完先跑项目测试再收尾。'),
      confidence: 0.7,
    });
  }

  if (tests?.ran && !tests.passed) {
    out.push({
      ...base,
      kind: 'failure',
      text: squeeze(command
        ? `\`${command}\` 没通过；先读失败输出，再决定改哪里。`
        : '这个任务的测试没通过；先读失败输出，再决定改哪里。'),
      confidence: 0.72,
    });
  }

  const acceptance = episode.outcome.acceptance;
  if (acceptance && acceptance.total > 0 && acceptance.passed < acceptance.total) {
    out.push({
      ...base,
      kind: 'failure',
      text: squeeze(`验收没过（${acceptance.passed}/${acceptance.total}）${episode.outcome.failure ? `：${episode.outcome.failure}` : '；别只写"已完成"，要让验收脚本真的跑通。'}`),
      confidence: 0.75,
    });
  }

  if (acceptance && acceptance.total > 0 && acceptance.passed === acceptance.total) {
    out.push({
      ...base,
      kind: 'acceptance',
      text: squeeze(`这个任务有 ${acceptance.total} 项验收，全部跑通才算完成；完成后复跑一遍再汇报。`),
      confidence: 0.6,
    });
  }

  if (appliesTo.length > 0) {
    out.push({
      ...base,
      kind: 'env-fact',
      text: squeeze(`改动通常落在 ${appliesTo.slice(0, 3).join('、')}；先读这些目录的现有写法再动手。`),
      confidence: 0.5,
    });
  }

  const rejected = episode.outcome.approvals?.rejected ?? 0;
  if (rejected > 0) {
    out.push({
      ...base,
      signature: universal,
      appliesTo: [],
      kind: 'constraint',
      text: `有 ${rejected} 次需要审批的操作被拒；执行前先说明意图和影响，不要直接调用。`,
      confidence: 0.8,
    });
  }

  if (episode.outcome.status === 'failed' && episode.outcome.failure) {
    out.push({
      ...base,
      kind: 'failure',
      text: squeeze(`同类任务失败过：${episode.outcome.failure}`),
      confidence: 0.6,
    });
  }

  return out;
}

/** 从改动文件推出适用 glob：取目录一级，最多 3 条 */
export function appliesToFromFiles(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    const normalized = file.replace(/\\/g, '/');
    const dir = dirname(normalized);
    if (!dir || dir === '.') continue;
    dirs.add(`${dir}/**`);
    if (dirs.size >= 3) break;
  }
  return [...dirs];
}

/* ------------------------------- 模型抽取 ------------------------------- */

export interface LlmLike {
  stream: (req: {
    model: string;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    maxTokens?: number;
    signal: AbortSignal;
  }) => AsyncGenerator<{ kind: string; delta?: string }>;
}

const EXTRACT_SYSTEM = [
  '你是编码 agent 的经验提炼器。给你一条任务 Episode（JSON），提炼 1–3 条可复用经验。',
  '只输出 JSON 数组，元素形如 {"kind":"recipe|failure|constraint|tool-usage|env-fact|acceptance","text":"一句话中文经验","confidence":0.0-1.0}。',
  '要求：具体、可执行、不要复述任务、不要编造 Episode 里没有的事实；没有值得记的就输出 []。',
].join('\n');

/** 让主模型提炼；解析失败或超时返回空数组（调用方退回规则） */
export async function extractLessonsWithModel(
  llm: LlmLike,
  model: string,
  episode: Episode,
  timeoutMs = 20_000,
): Promise<LessonSeed[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const compact = {
    kind: episode.kind,
    mode: episode.mode,
    signature: episode.signature,
    actions: episode.actions,
    outcome: episode.outcome,
    evidence: episode.evidence,
    learnable: episode.learnable,
  };
  let text = '';
  try {
    for await (const chunk of llm.stream({
      model,
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM },
        { role: 'user', content: JSON.stringify(compact) },
      ],
      maxTokens: 400,
      signal: controller.signal,
    })) {
      if (chunk.kind === 'text' && chunk.delta) text += chunk.delta;
    }
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }

  const candidates = parseLessonArray(text);
  return candidates.map((candidate) => ({
    kind: candidate.kind,
    text: squeeze(candidate.text),
    signature: episode.signature,
    appliesTo: appliesToFromFiles(episode.actions.filesChanged ?? []),
    confidence: clamp(candidate.confidence, 0.3, 0.95),
    ttlDays: DEFAULT_TTL_DAYS,
    sourceEpisodes: [episode.episodeId],
  }));
}

const KINDS: LessonKind[] = ['constraint', 'recipe', 'failure', 'tool-usage', 'env-fact', 'acceptance'];

interface ParsedCandidate {
  kind: LessonKind;
  text: string;
  confidence: number;
}

function parseLessonArray(text: string): ParsedCandidate[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: ParsedCandidate[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const kind = record.kind;
    const textValue = record.text;
    if (typeof kind !== 'string' || !KINDS.includes(kind as LessonKind)) continue;
    if (typeof textValue !== 'string' || textValue.trim().length < 4) continue;
    out.push({
      kind: kind as LessonKind,
      text: textValue,
      confidence: typeof record.confidence === 'number' ? record.confidence : 0.6,
    });
  }
  return out;
}

/* -------------------------------- 打分 -------------------------------- */

export interface ScoreOptions {
  /** 当前任务的签名；'*' 代表未知 */
  signature?: string;
  now?: Date;
}

/** 0..1.4：越低越不该注入 */
export function scoreLesson(lesson: Lesson, query: string, options: ScoreOptions = {}): number {
  const now = options.now ?? new Date();
  const ageDays = Math.max(0, (now.getTime() - Date.parse(lesson.ts)) / 86_400_000);
  const ttl = Math.max(1, lesson.ttlDays);
  if (ageDays > ttl) return 0;
  const recency = 1 - (ageDays / ttl) * 0.5;
  const supportRatio = (lesson.support + 1) / (lesson.support + lesson.contradict + 1);
  const base = clamp(lesson.confidence, 0, 1) * recency * supportRatio;

  const queryTokens = tokenize(query);
  const lessonTokens = new Set(tokenize(`${lesson.text} ${lesson.appliesTo.join(' ')}`));
  const overlap = queryTokens.length === 0
    ? 0
    : queryTokens.filter((token) => lessonTokens.has(token)).length / queryTokens.length;
  const relevance = 0.5 + 0.5 * overlap;

  const signatureBonus = options.signature
    ? lesson.signature === options.signature
      ? 0.3
      : lesson.signature === '*'
        ? 0.1
        : 0
    : 0;

  return base * relevance + signatureBonus;
}

function tokenize(text: string): string[] {
  return (text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter((token) => token.length >= 2);
}

/** 查询相关：至少有一个词重叠；空查询视为相关（列出全部） */
export function lessonMatchesQuery(lesson: Lesson, query: string): boolean {
  const tokens = tokenize(query);
  if (tokens.length === 0) return true;
  const text = `${lesson.text} ${lesson.appliesTo.join(' ')}`.toLowerCase();
  return tokens.some((token) => text.includes(token));
}

function squeeze(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > MAX_TEXT ? `${normalized.slice(0, MAX_TEXT)}…` : normalized;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** 给任务文本算签名（与 Episode 同一口径，注入时才能对齐） */
export function signatureOfTask(text: string): string {
  return signatureOf(text);
}
