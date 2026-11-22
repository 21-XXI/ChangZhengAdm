/**
 * ask_user：把"对齐"变成一个可回答的询问框，而不是在正文里列问题等用户自己猜。
 *
 * 工具本身不碰 UI：运行时注入 handler。Web 用 SSE + POST 回答，终端用 readline；
 * 没有通道时返回 ASK_UNAVAILABLE，模型应改为直接说明假设并继续。
 */

import { HarnessError } from '../../../kernel/ids.ts';
import type { ToolContext } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskUserRequest {
  question: string;
  header?: string;
  options?: AskOption[];
  multiSelect?: boolean;
}

export interface AskUserAnswer {
  /** 自由文本回答；选项回答时也可以带说明 */
  answer?: string;
  /** 选中的选项 label（多选时多项） */
  selected?: string[];
  /** 用户直接跳过 */
  skipped?: boolean;
}

export type AskUserHandler = (request: AskUserRequest, ctx: ToolContext) => Promise<AskUserAnswer>;

interface AskUserArgs extends AskUserRequest {}

export function createAskUserTool(handler?: AskUserHandler) {
  return defineTool<AskUserArgs>({
    name: 'ask_user',
    description:
      '向用户提一个需要对齐的问题，并等待回答。适合目标模糊、边界不清、方案有取舍时使用；一次只问一个关键问题。' +
      '能根据上下文合理假设的就不要问。',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '要问用户的具体问题' },
        header: { type: 'string', description: '短标题（可选，不超过 12 字）' },
        options: {
          type: 'array',
          description: '可选项；给出选项时用户可以直接点选，也可以自己输入',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              description: { type: 'string' },
            },
          },
        },
        multiSelect: { type: 'boolean', description: '是否允许多选' },
      },
      required: ['question'],
    },
    timeoutMs: 300_000,
    isConcurrencySafe: () => false,
    render: (_args, value) => String((value as { text?: string })?.text ?? value),
    async run(args, ctx) {
      if (!handler) {
        throw new HarnessError(
          'ASK_UNAVAILABLE',
          '当前运行没有用户提问通道；请直接说明你的假设并继续，不要反复追问。',
        );
      }
      const answer = await handler(
        {
          question: args.question,
          header: args.header,
          options: Array.isArray(args.options) ? args.options.slice(0, 8) : undefined,
          multiSelect: Boolean(args.multiSelect),
        },
        ctx,
      );

      if (answer.skipped) return { skipped: true, text: '用户跳过了这个问题。' };
      const selected = (answer.selected ?? []).filter(Boolean);
      const text = answer.answer?.trim();
      return {
        selected,
        answer: text,
        text: selected.length > 0
          ? `用户选择：${selected.join('、')}${text ? `；补充：${text}` : ''}`
          : `用户回答：${text || '（空）'}`,
      };
    },
  });
}

