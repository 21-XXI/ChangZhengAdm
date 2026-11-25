/**
 * 从失败簇自动生成候选（P3）。
 *
 * 两条路：
 * 1. 规则：把高支持的 failure Lesson 当候选 prompt 段（离线、确定性）；
 * 2. 模型：把失败簇摘要交给主模型，产出 prompt 候选，或产出一个完整工具插件
 *    （插件代码 + 契约用例），过结构校验与契约测试后才成为候选。
 *
 * 纪律：生成不等于生效——所有候选仍然要走 Gate C 评测 + 人工批准。
 */

import { join } from 'node:path';
import type { GateCandidate } from './policies.ts';
import type { Lesson, LessonKind } from './types.ts';
import type { LlmLike } from './lessons.ts';
import type { LessonStore } from './lesson-store.ts';
import type { PolicyStore } from './policy-store.ts';
import type { MemoryStore } from './store.ts';
import { createHash } from 'node:crypto';
import { runContractTests, validateToolArtifact, writeToolArtifact } from './artifacts.ts';
import type { ContractResult, ToolArtifact } from './artifacts.ts';

export interface GenerationDeps {
  episodes: MemoryStore;
  lessons: LessonStore;
  policies: PolicyStore;
  /** 工作区：契约测试的 cwd 与安装目标 */
  workspace: string;
  /** 记忆根目录：gate 暂存目录 */
  memoryRoot: string;
  model?: string;
  llm?: LlmLike | null;
  now?: () => Date;
}

export interface GenerateResult {
  created: GateCandidate[];
  skipped: string[];
}

export interface FailureCluster {
  signature: string;
  count: number;
  failureTexts: string[];
  episodeIds: string[];
}

/** 失败簇：同一任务签名的失败 Episode 聚在一起 */
export function failureClusters(deps: GenerationDeps, limit = 8): FailureCluster[] {
  const failed = deps.episodes
    .list({ limit: 300 })
    .filter((episode) => {
      const acceptance = episode.outcome.acceptance;
      const acceptanceFailed = Boolean(acceptance && acceptance.passed < acceptance.total);
      return acceptanceFailed || episode.outcome.status === 'failed' || episode.outcome.status === 'error';
    });
  const bySignature = new Map<string, FailureCluster>();
  for (const episode of failed) {
    const cluster = bySignature.get(episode.signature) ?? {
      signature: episode.signature,
      count: 0,
      failureTexts: [],
      episodeIds: [],
    };
    cluster.count += 1;
    if (episode.outcome.failure && !cluster.failureTexts.includes(episode.outcome.failure)) {
      cluster.failureTexts.push(episode.outcome.failure);
    }
    cluster.episodeIds.push(episode.episodeId);
    bySignature.set(episode.signature, cluster);
  }
  return [...bySignature.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit);
}

function hash6(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 6);
}

function existingPromptTexts(deps: GenerationDeps): Set<string> {
  const texts = new Set<string>();
  const current = deps.policies.current();
  for (const section of current.spec.promptSections ?? []) texts.add(section.text.trim());
  for (const candidate of deps.policies.candidates()) {
    if (candidate.status === 'rejected') continue;
    for (const section of candidate.specPatch.promptSections ?? []) texts.add(section.text.trim());
  }
  return texts;
}

function promptSectionFor(lesson: Lesson): { name: string; text: string; order: number } {
  return {
    name: `policy.remember-${hash6(lesson.lessonId + lesson.text)}`,
    text: `## 避免重犯\n- ${lesson.text}`,
    order: 95,
  };
}

/** 规则候选：失败 Lesson → prompt 段 */
export function generatePromptCandidates(deps: GenerationDeps, limit = 3): GenerateResult {
  const created: GateCandidate[] = [];
  const skipped: string[] = [];
  const clusters = failureClusters(deps);
  const known = existingPromptTexts(deps);

  const failureLessons = deps.lessons
    .list({ kind: 'failure', limit: 100 })
    .sort((a, b) => b.support - a.support || b.confidence - a.confidence);

  for (const lesson of failureLessons) {
    if (created.length >= limit) break;
    const section = promptSectionFor(lesson);
    if (known.has(section.text.trim())) {
      skipped.push(`已有同类候选/策略：${lesson.text.slice(0, 40)}`);
      continue;
    }
    const cluster = clusters.find((item) => item.signature === lesson.signature) ?? clusters[0];
    if (!cluster) {
      skipped.push(`没有失败簇证据：${lesson.text.slice(0, 40)}`);
      continue;
    }
    const candidate = deps.policies.createCandidate({
      kind: 'prompt',
      title: `避免重犯：${lesson.text.slice(0, 24)}`,
      why: `失败簇 ${cluster.count} 次（签名 ${cluster.signature}）；经验支持 ${lesson.support} 次`,
      specPatch: { promptSections: [section] },
      evidenceEpisodes: [...new Set([...cluster.episodeIds, ...lesson.sourceEpisodes])].slice(0, 20),
    });
    created.push(candidate);
    known.add(section.text.trim());
  }

  if (created.length === 0 && failureLessons.length === 0) {
    // 没有任何 failure Lesson，但有连续的失败簇：用簇里的原始失败文本兜底
    for (const cluster of clusters) {
      if (created.length >= limit) break;
      if (cluster.count < 3 || cluster.failureTexts.length === 0) continue;
      const text = `## 该任务的教训\n${cluster.failureTexts.map((item) => `- ${item}`).join('\n')}`;
      if (known.has(text.trim())) continue;
      created.push(deps.policies.createCandidate({
        kind: 'prompt',
        title: `失败簇：${cluster.signature}`,
        why: `同一签名失败 ${cluster.count} 次，先总结教训再重试`,
        specPatch: { promptSections: [{ name: `policy.cluster-${hash6(cluster.signature)}`, text, order: 95 }] },
        evidenceEpisodes: cluster.episodeIds.slice(0, 20),
      }));
      known.add(text.trim());
    }
  }

  if (created.length === 0 && skipped.length === 0) skipped.push('没有足够证据生成候选（需要失败 Episode 或 failure Lesson）');
  return { created, skipped };
}

/* ------------------------------ 模型生成 ------------------------------ */

const PROMPT_SYSTEM = [
  '你是编码 agent 的经验工程师。输入是失败簇摘要与现有策略。',
  '最多提出 3 条候选，每条输出 JSON：{"title":"短标题","why":"依据（引用簇/次数）","text":"要追加到系统提示词的段落（中文，具体可执行）"}。',
  '只输出 JSON 数组；没有值得提的就输出 []。不要编造证据。',
].join('\n');

const TOOL_SYSTEM = [
  '你是工具作者。根据失败簇，设计一个能补上能力缺口的最小工具插件。',
  '输出一个 JSON 对象：{"pluginId":"kebab-case","title":"...","why":"...","description":"...",',
  '"files":{"index.ts":"完整 TypeScript 源码","README.md":"说明"},"cases":[{"name":"用例名","args":{}}]}。',
  'index.ts 必须是 ES module，导出 default { id, setup(ctx) }；setup 用 ctx.tools.register 注册至少一个工具（ToolDef：name/description/parameters/run）。',
  '不要 import harness 内部模块；只用 node 内置模块。cases 至少 1 条，用来验证它真的能跑。只输出 JSON。',
].join('\n');

async function collectText(
  llm: LlmLike,
  model: string,
  system: string,
  user: string,
  maxTokens: number,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let text = '';
  try {
    for await (const chunk of llm.stream({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      maxTokens,
      signal: controller.signal,
    })) {
      if (chunk.kind === 'text' && chunk.delta) text += chunk.delta;
    }
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
  return text;
}

/** 模型候选：失败簇 → prompt 候选（解析失败安静退回规则） */
export async function generatePromptCandidatesWithModel(
  deps: GenerationDeps,
  limit = 3,
): Promise<GenerateResult> {
  if (!deps.llm || !deps.model) return generatePromptCandidates(deps, limit);
  const clusters = failureClusters(deps);
  if (clusters.length === 0) return { created: [], skipped: ['没有失败簇'] };
  const lessons = deps.lessons
    .list({ kind: 'failure', limit: 30 })
    .map((lesson) => ({ text: lesson.text, support: lesson.support, signature: lesson.signature }));

  const text = await collectText(
    deps.llm,
    deps.model,
    PROMPT_SYSTEM,
    JSON.stringify({ clusters, failureLessons: lessons, currentPrompt: deps.policies.current().spec.promptSections ?? [] }),
    600,
    20_000,
  );
  const parsed = parseJsonArray(text);
  if (parsed.length === 0) return generatePromptCandidates(deps, limit);

  const created: GateCandidate[] = [];
  const skipped: string[] = [];
  const known = existingPromptTexts(deps);
  for (const item of parsed.slice(0, limit)) {
    const record = item as Record<string, unknown>;
    const body = typeof record.text === 'string' ? record.text.trim() : '';
    if (!body) continue;
    if (known.has(body)) {
      skipped.push('模型候选与现有策略重复');
      continue;
    }
    created.push(deps.policies.createCandidate({
      kind: 'prompt',
      title: String(record.title ?? '模型候选').slice(0, 60),
      why: String(record.why ?? '模型根据失败簇提出').slice(0, 300),
      specPatch: { promptSections: [{ name: `policy.model-${hash6(body)}`, text: body, order: 95 }] },
      evidenceEpisodes: clusters.flatMap((cluster) => cluster.episodeIds).slice(0, 20),
    }));
    known.add(body);
  }
  if (created.length === 0) return generatePromptCandidates(deps, limit);
  return { created, skipped };
}

/** 模型候选：失败簇 → 工具插件（结构校验 + 契约测试通过才成为候选） */
export async function generateToolCandidate(
  deps: GenerationDeps,
  options: { timeoutMs?: number } = {},
): Promise<GenerateResult> {
  if (!deps.llm || !deps.model) {
    return { created: [], skipped: ['工具生成需要模型后端（设置 HARNESS_API_KEY 后启用）'] };
  }
  const clusters = failureClusters(deps, 4);
  if (clusters.length === 0) return { created: [], skipped: ['没有失败簇，不凭空造工具'] };

  const text = await collectText(
    deps.llm,
    deps.model,
    TOOL_SYSTEM,
    JSON.stringify({ clusters }),
    1600,
    options.timeoutMs ?? 40_000,
  );
  const candidateObject = parseJsonObject(text);
  if (!candidateObject) return { created: [], skipped: ['模型没有返回合法 JSON，未创建候选'] };

  let artifact: ToolArtifact;
  try {
    artifact = validateToolArtifact(candidateObject);
  } catch (error) {
    return { created: [], skipped: [error instanceof Error ? error.message : String(error)] };
  }

  // 先落盘到 gate 暂存区并跑契约测试
  const staging = join(deps.memoryRoot, 'gate', '_staging', artifact.pluginId);
  writeToolArtifact(staging, artifact);
  const contract: ContractResult = runContractTests(artifact, staging, {
    workspace: deps.workspace,
    timeoutMs: options.timeoutMs ?? 20_000,
  });
  if (!contract.ok) {
    return {
      created: [],
      skipped: [`契约测试未通过：${contract.error ?? contract.results.filter((item) => !item.ok).map((item) => `${item.name}: ${item.error}`).join('；')}`],
    };
  }

  const candidate = deps.policies.createCandidate({
    kind: 'tool-plugin',
    title: artifact.title ?? `工具插件：${artifact.pluginId}`,
    why: artifact.description ?? `失败簇 ${clusters[0].count} 次，补一个工具弥补缺口`,
    specPatch: {},
    artifact,
    contract,
    evidenceEpisodes: clusters.flatMap((cluster) => cluster.episodeIds).slice(0, 20),
  });
  return { created: [candidate], skipped: [] };
}

/* ------------------------------- 解析工具 ------------------------------- */

function parseJsonArray(text: string): unknown[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end <= start) return [];
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseJsonObject(text: string): unknown | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}
