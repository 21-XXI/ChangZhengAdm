/**
 * 记忆工具：agent 只能通过这三个工具“回忆”，不直接读写记忆库。
 *
 * - memory_search：按查询找 Lesson（返回 id + 摘要 + 分数）；
 * - memory_read：按 id 分级读（abstract / overview / full）；
 * - memory_forget：追加墓碑，不物理删。
 */

import { defineTool } from '../../kernel/tools/registry.ts';
import type { ToolDef } from '../../kernel/tools/registry.ts';
import type { LessonStore } from './lesson-store.ts';
import type { Lesson, LessonKind } from './types.ts';
import { scoreLesson } from './lessons.ts';

export interface MemoryToolDeps {
  lessons: LessonStore;
  /** 工具名会进系统提示词，命名必须稳定 */
  prefix?: string;
}

export const MEMORY_TOOL_NAMES = ['memory_search', 'memory_read', 'memory_forget'];

const TIER_CHARS: Record<string, number> = {
  abstract: 240,
  overview: 800,
  full: Number.MAX_SAFE_INTEGER,
};

export function createMemoryTools(deps: MemoryToolDeps): ToolDef[] {
  const prefix = deps.prefix ?? 'memory';

  const search = defineTool<{ query: string; kind?: LessonKind; limit?: number }>({
    name: `${prefix}_search`,
    description: '检索历史任务沉淀下来的经验（Lesson）：返回 id、摘要与置信度。只读，不访问文件。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查的任务/代码主题' },
        kind: { type: 'string', enum: ['constraint', 'recipe', 'failure', 'tool-usage', 'env-fact', 'acceptance'] },
        limit: { type: 'number', description: '最多返回几条，默认 5' },
      },
      required: ['query'],
    },
    isConcurrencySafe: () => true,
    run: async (args) => {
      const limit = Math.max(1, Math.min(20, args.limit ?? 5));
      const matched = deps.lessons.search(args.query ?? '', { kind: args.kind, limit: 50 });
      const entries = matched
        .map((lesson) => ({ lesson, score: scoreLesson(lesson, args.query ?? '') }))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ lesson, score }) => ({
          lessonId: lesson.lessonId,
          kind: lesson.kind,
          text: lesson.text,
          confidence: lesson.confidence,
          support: lesson.support,
          score: Math.round(score * 1000) / 1000,
        }));
      return { lessons: entries };
    },
    render: (_args, value) => {
      const lessons = (value as { lessons: Array<Record<string, unknown>> }).lessons;
      if (lessons.length === 0) return '没有匹配的记忆。';
      return lessons
        .map((lesson) => `- ${lesson.lessonId} [${lesson.kind}] ${lesson.text}（conf ${lesson.confidence} · score ${lesson.score}）`)
        .join('\n');
    },
  });

  const read = defineTool<{ lessonId: string; tier?: 'abstract' | 'overview' | 'full' }>({
    name: `${prefix}_read`,
    description: '按 id 读取一条记忆；tier=abstract（摘要）/overview（较长）/full（全文）。',
    parameters: {
      type: 'object',
      properties: {
        lessonId: { type: 'string' },
        tier: { type: 'string', enum: ['abstract', 'overview', 'full'] },
      },
      required: ['lessonId'],
    },
    isConcurrencySafe: () => true,
    run: async (args) => {
      const lesson = deps.lessons.get(args.lessonId ?? '');
      if (!lesson) throw new Error(`没有这条记忆：${args.lessonId}`);
      const tier = args.tier ?? 'abstract';
      const limit = TIER_CHARS[tier] ?? TIER_CHARS.abstract;
      return {
        lessonId: lesson.lessonId,
        kind: lesson.kind,
        tier,
        text: lesson.text.length > limit ? `${lesson.text.slice(0, limit)}…` : lesson.text,
        confidence: lesson.confidence,
        support: lesson.support,
        sourceEpisodes: lesson.sourceEpisodes,
      };
    },
    render: (_args, value) => {
      const lesson = value as Lesson & { text: string };
      return `[${lesson.kind}] ${lesson.text}`;
    },
  });

  const forget = defineTool<{ lessonId: string }>({
    name: `${prefix}_forget`,
    description: '遗忘一条记忆（追加墓碑，可审计、不物理删除）。',
    parameters: {
      type: 'object',
      properties: { lessonId: { type: 'string' } },
      required: ['lessonId'],
    },
    isConcurrencySafe: () => false,
    run: async (args) => {
      const forgotten = deps.lessons.forget(args.lessonId ?? '');
      return { lessonId: args.lessonId, forgotten: Boolean(forgotten) };
    },
    render: (_args, value) => {
      const result = value as { lessonId?: string; forgotten: boolean };
      return result.forgotten ? `已遗忘：${result.lessonId}` : `没有可遗忘的记忆：${result.lessonId}`;
    },
  });

  return [search, read, forget];
}
