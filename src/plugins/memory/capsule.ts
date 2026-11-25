/**
 * Capsule：把检索到的 Lesson 压成有界的注入文本。
 *
 * 纪律：
 * - 有界：默认 ≤6000 字符（约 1.5k token），超了按相关度截断；
 * - 稳定：同一任务文本生成同样的胶囊，放进系统提示词后不会每轮抖动；
 * - 可解释：带来源数量与置信度，冲突时以当前代码为准。
 */

import type { Lesson, LessonKind } from './types.ts';
import { lessonMatchesQuery, scoreLesson } from './lessons.ts';

export interface CapsuleOptions {
  query: string;
  signature?: string;
  /** 字符预算（≈token×4） */
  budgetChars?: number;
  maxLessons?: number;
  minScore?: number;
  now?: Date;
  /** 用户对来源 Episode 的反馈：down 降权、up 轻微加权 */
  signalFor?: (episodeId: string) => 'up' | 'down' | null;
}

export interface CapsuleEntry {
  lesson: Lesson;
  score: number;
}

export interface CapsuleResult {
  text: string;
  entries: CapsuleEntry[];
  chars: number;
}

const KIND_ORDER: LessonKind[] = ['constraint', 'recipe', 'failure', 'tool-usage', 'env-fact', 'acceptance'];

const KIND_LABEL: Record<LessonKind, string> = {
  constraint: '约束',
  recipe: '做法',
  failure: '教训',
  'tool-usage': '工具',
  'env-fact': '环境',
  acceptance: '验收',
};

export function buildCapsule(lessons: Lesson[], options: CapsuleOptions): CapsuleResult {
  const budget = Math.max(200, options.budgetChars ?? 6000);
  const maxLessons = Math.max(1, Math.min(20, options.maxLessons ?? 8));
  const minScore = options.minScore ?? 0.2;
  const entries = lessons
    .filter((lesson) => !lesson.deleted)
    .filter((lesson) => {
      // 相关：命中查询词、通用经验、或任务签名完全一致
      const sameTask = Boolean(options.signature && lesson.signature === options.signature);
      return lessonMatchesQuery(lesson, options.query) || lesson.signature === '*' || sameTask;
    })
    .map((lesson) => {
      const base = scoreLesson(lesson, options.query, { signature: options.signature, now: options.now });
      const signals = options.signalFor
        ? lesson.sourceEpisodes.map((episodeId) => options.signalFor!(episodeId)).filter((value): value is 'up' | 'down' => value !== null)
        : [];
      const modifier = signals.includes('down') ? 0.5 : signals.includes('up') ? 1.1 : 1;
      return { lesson, score: base * modifier };
    })
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxLessons);

  if (entries.length === 0) return { text: '', entries: [], chars: 0 };

  const header = '## 记忆（历史任务的经验，按相关度排序；与当前代码冲突时以代码为准）';
  const lines: string[] = [header];
  let chars = header.length + 1;
  for (const entry of entries.sort((a, b) => KIND_ORDER.indexOf(a.lesson.kind) - KIND_ORDER.indexOf(b.lesson.kind) || b.score - a.score)) {
    const line = `- [${KIND_LABEL[entry.lesson.kind]}] ${entry.lesson.text}（支持 ${entry.lesson.support}，置信 ${entry.lesson.confidence.toFixed(2)}）`;
    if (chars + line.length + 1 > budget) break;
    lines.push(line);
    chars += line.length + 1;
  }

  if (lines.length === 1) return { text: '', entries: [], chars: 0 };
  const text = lines.join('\n');
  return { text, entries, chars: text.length };
}
