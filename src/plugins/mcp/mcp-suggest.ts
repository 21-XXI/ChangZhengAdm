/**
 * suggest_mcp：当现有工具不够时，给系统 agent 一份可讨论的候选清单。
 *
 * 只推荐，不安装。系统 agent 拿到候选后应当用 ask_user 让用户选：
 * 下载/更换服务、沿用降级方案、缩小范围或取消。
 */

import { defineTool } from '../../kernel/tools/registry.ts';
import { suggestionConfig, suggestMcpServers } from './suggestions.ts';

export function createSuggestMcpTool(getInstalled: () => string[]) {
  return defineTool<{ need: string }>({
    name: 'suggest_mcp',
    description:
      '根据缺少的能力推荐 MCP 服务（浏览器/GitHub/数据库/抓取等）。只返回候选项与配置片段，不下载、不写盘。' +
      '拿到结果后用 ask_user 与用户讨论：下载/更换、沿用降级、缩小范围或取消。',
    parameters: {
      type: 'object',
      properties: {
        need: { type: 'string', description: '缺少的能力或想完成的事，例如“浏览器截图”“查 GitHub PR”' },
      },
      required: ['need'],
    },
    isConcurrencySafe: () => true,
    async run(args) {
      const installed = getInstalled();
      const suggestions = suggestMcpServers(args.need, installed);
      return {
        suggestions: suggestions.map((suggestion) => ({
          id: suggestion.id,
          label: suggestion.label,
          description: suggestion.description,
          note: suggestion.note,
          config: suggestionConfig(suggestion),
        })),
        installed,
      };
    },
    render(_args, value) {
      const data = value as { suggestions?: Array<{ label: string; description: string; note: string }> };
      if (!data.suggestions?.length) return '没有匹配的 MCP 推荐；请与用户讨论沿用降级方案或缩小范围。';
      return [
        '可讨论的 MCP 候选（未安装）：',
        ...data.suggestions.map((item) => `- ${item.label}：${item.description}（${item.note}）`),
        '请用 ask_user 让用户选择：下载/更换、沿用降级、缩小范围或取消。',
      ].join('\n');
    },
  });
}

