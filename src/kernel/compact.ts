/**
 * 压缩：把"太长的旧历史"换成一条摘要，用 surfaceOp.replace 盖住原区间。
 *
 * 三条纪律：
 * 1. 日志不删，只盖区间 —— 回放、审计、fork 全部依赖这一点。
 * 2. 摘要占据被替换区间的起点，而不是追加到末尾 —— 否则模型会看到"最近一句话"排在摘要前面。
 * 3. 不在工具配对中间切 —— 宁可少压一点，也不能让 tool 消息失去它的 assistant 调用。
 */

import type { ChatMessage, LlmAdapter, ToolSchema } from './events.ts';
import type { Session } from './session.ts';
import { estimateMessageTokens } from './tokens.ts';

export interface CompactionConfig {
  enabled: boolean;
  contextWindow: number;
  /** 超过 contextWindow * thresholdRatio 触发 */
  thresholdRatio: number;
  /** 保留尾部约占历史 token 的比例 */
  retainRatio: number;
}

export const DEFAULT_COMPACTION: CompactionConfig = {
  enabled: true,
  contextWindow: 64_000,
  thresholdRatio: 0.75,
  retainRatio: 0.16,
};

export interface CompactResult {
  compacted: boolean;
  reason: string;
  fromSeq?: number;
  toSeq?: number;
  summary?: string;
}

const SUMMARIZER_PROMPT = [
  '你是对话压缩器。把给定的 agent 对话历史压成一份后续可用的简报。',
  '',
  '要求：',
  '- 用第三人称、按时间顺序写，只保留"接着干活需要知道的东西"：用户目标、已确认的事实、做过的决定、改过哪些文件、遇到的问题、尚未完成的事。',
  '- 明确写出还没做完的下一步。',
  '- 不要复述工具返回的原文，只要结论（例如"package.json 显示 name=mini-harness，version=0.0.1"）。',
  '- 不超过 400 字，纯文本，不要 Markdown 标题。',
].join('\n');

function renderTranscript(entries: Array<{ message: ChatMessage }>): string {
  const lines: string[] = [];
  for (const { message } of entries) {
    const who =
      message.role === 'tool'
        ? `工具结果(${message.toolCallId ?? ''})`
        : message.role === 'user'
          ? '用户'
          : message.role === 'assistant'
            ? '助手'
            : '系统';
    const text = message.content.length > 1200 ? `${message.content.slice(0, 1200)}…` : message.content;
    const calls = message.toolCalls?.length
      ? ` [调用工具: ${message.toolCalls.map((call) => call.name).join(', ')}]`
      : '';
    lines.push(`${who}: ${text}${calls}`);
  }
  let transcript = lines.join('\n\n');
  if (transcript.length > 24_000) {
    transcript = `${transcript.slice(0, 6_000)}\n\n…（中间省略）…\n\n${transcript.slice(-18_000)}`;
  }
  return transcript;
}

async function summarize(
  llm: LlmAdapter,
  model: string,
  transcript: string,
  signal: AbortSignal,
): Promise<string> {
  let text = '';
  let error = '';
  for await (const chunk of llm.stream({
    model,
    messages: [
      { role: 'system', content: SUMMARIZER_PROMPT },
      { role: 'user', content: `以下是需要压缩的对话历史：\n\n${transcript}` },
    ],
    signal,
  })) {
    if (chunk.kind === 'text') text += chunk.delta;
    if (chunk.kind === 'finish' && chunk.reason === 'error') {
      error = chunk.error?.message ?? '摘要请求失败';
    }
  }
  if (error) throw new Error(`压缩失败：${error}`);
  return text.trim();
}

export interface CompactDeps {
  session: Session;
  llm: LlmAdapter;
  model: string;
  tools?: ToolSchema[];
  retainRatio?: number;
  signal: AbortSignal;
}

export interface CompactionPlan {
  /** 保留区在 entries 里的起始下标（同时也是摘要插入位置） */
  boundary: number;
  fromSeq: number;
  toSeq: number;
}

/**
 * 纯函数：算出该压哪一段。单独抽出来是因为"边界不能切在工具配对中间"这条最容易写错，
 * 值得被单元测试直接盯住。
 */
export function planCompaction(
  entries: Array<{ seq: number; message: ChatMessage }>,
  retainRatio: number,
): CompactionPlan | null {
  // 开头的 system 消息永远不压
  let start = 0;
  while (start < entries.length && entries[start].message.role === 'system') start++;
  if (entries.length - start < 4) return null;

  const compactable = entries.slice(start);
  const total = compactable.reduce((sum, entry) => sum + estimateMessageTokens(entry.message), 0);
  const target = Math.max(1, Math.ceil(total * retainRatio));

  // 从尾部往前留够 target token
  let tailTokens = 0;
  let relBoundary = compactable.length;
  for (let i = compactable.length - 1; i >= 0; i--) {
    tailTokens += estimateMessageTokens(compactable[i].message);
    relBoundary = i;
    if (tailTokens >= target) break;
  }

  // 若保留区以 tool 结果开头，说明它的 assistant 调用被切走了 —— 把这段 tool 一起压掉
  while (relBoundary < compactable.length && compactable[relBoundary].message.role === 'tool') {
    relBoundary++;
  }

  // 但至少留一条非 tool 的消息：不能把整段历史压空，也不能留下"没有尾巴"的可见面
  let lastNonTool = compactable.length - 1;
  while (lastNonTool >= 0 && compactable[lastNonTool].message.role === 'tool') lastNonTool--;
  if (lastNonTool <= 0) return null;
  if (relBoundary > lastNonTool) relBoundary = lastNonTool;

  if (relBoundary <= 1) return null;

  return {
    boundary: start + relBoundary,
    fromSeq: entries[start].seq,
    toSeq: entries[start + relBoundary - 1].seq,
  };
}

export async function compactSession(deps: CompactDeps): Promise<CompactResult> {
  const entries = deps.session.surfaceEntries();
  const plan = planCompaction(entries, deps.retainRatio ?? 0.16);
  if (!plan) {
    return { compacted: false, reason: '没有足够的历史可压缩' };
  }

  const head = entries.slice(0, plan.boundary);
  const transcript = renderTranscript(head);
  const summary = await summarize(deps.llm, deps.model, transcript, deps.signal);
  if (!summary) {
    return { compacted: false, reason: '摘要为空，放弃压缩' };
  }

  deps.session.appendCompaction(summary, plan.fromSeq, plan.toSeq);
  deps.session.flush();

  return { compacted: true, reason: 'ok', fromSeq: plan.fromSeq, toSeq: plan.toSeq, summary };
}
