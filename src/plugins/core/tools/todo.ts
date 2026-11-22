/**
 * todo 工具：给模型一块显式的任务板，避免长任务跑着跑着自己忘了要干什么。
 * M0 存在内存里（按 session 隔离），重启即丢 —— 这是刻意的，不要过早持久化。
 */

import { defineTool } from '../../../kernel/tools/registry.ts';

type TodoStatus = 'pending' | 'in_progress' | 'completed';

interface TodoItem {
  content: string;
  status: TodoStatus;
}

const board = new Map<string, TodoItem[]>();

export function readTodoBoard(sessionId: string): TodoItem[] {
  return board.get(sessionId) ?? [];
}

export const todoTool = defineTool<{ items: TodoItem[] }>({
  name: 'todo_write',
  description:
    '整表覆盖写入当前任务清单。多步任务开始时先列清单，每完成一项就更新状态，避免做到一半丢失目标。',
  parameters: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        description: '任务列表，每项 { content, status }，status 取 pending | in_progress | completed',
      },
    },
    required: ['items'],
  },
  isConcurrencySafe: () => false,
  async run(args, ctx) {
    if (!Array.isArray(args.items)) {
      throw new Error('items 必须是数组');
    }
    const items: TodoItem[] = args.items.map((raw, i) => {
      const item = raw as Partial<TodoItem>;
      if (typeof item?.content !== 'string' || !item.content.trim()) {
        throw new Error(`第 ${i + 1} 项缺少 content`);
      }
      const status: TodoStatus =
        item.status === 'in_progress' || item.status === 'completed' ? item.status : 'pending';
      return { content: item.content.trim(), status };
    });
    board.set(ctx.sessionId, items);
    return { items, counts: countByStatus(items) };
  },
  render(_args, value) {
    const v = value as { items: TodoItem[]; counts: Record<TodoStatus, number> };
    const marks: Record<TodoStatus, string> = {
      pending: '[ ]',
      in_progress: '[~]',
      completed: '[x]',
    };
    const lines = v.items.map((item) => `${marks[item.status]} ${item.content}`);
    const { completed, in_progress, pending } = v.counts;
    return `${lines.join('\n')}\n\n已完成 ${completed} · 进行中 ${in_progress} · 待办 ${pending}`;
  },
});

function countByStatus(items: TodoItem[]): Record<TodoStatus, number> {
  const counts: Record<TodoStatus, number> = { pending: 0, in_progress: 0, completed: 0 };
  for (const item of items) counts[item.status]++;
  return counts;
}

