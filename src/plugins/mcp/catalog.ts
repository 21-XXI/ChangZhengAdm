/**
 * MCP 工具的"按需启用"选择器。
 *
 * 没有向量检索，也不假装有：用中英文关键词 + 服务/工具名匹配，够把"写浏览器测试"、
 * "查 GitHub PR"、"查数据库"这类明显需求对上；匹配不到就不塞工具，避免每步都背着
 * 一堆无关 schema。
 *
 * 显式选择优先：节点/角色的 `mcpTools` 一旦存在（包括空数组），就完全按它来。
 */

import type { McpToolInfo } from './registry.ts';
import type { TaskNode } from '../workflow/orchestrator/types.ts';

/** 常见能力词：中英文都收，避免只认英文描述 */
const CAPABILITIES: Record<string, string[]> = {
  browser: ['browser', 'playwright', 'puppeteer', 'screenshot', '网页', '浏览器', '截图', '点击', '爬取', 'web page'],
  github: ['github', 'pull request', 'issue', '仓库', '代码库', 'pr ', 'review pr'],
  database: ['sql', 'sqlite', 'postgres', 'mysql', 'database', '数据库', '建表', '查询语句'],
  fetch: ['fetch', 'http', 'url', '抓取', '请求网页', '下载'],
  filesystem: ['filesystem', 'file system', '文件系统', '目录树'],
  memory: ['memory', 'knowledge', '知识库', '记忆'],
  search: ['web search', 'search engine', '搜索', '联网'],
  slack: ['slack', '飞书', '钉钉'],
  notion: ['notion', '文档库'],
};

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', '实现', '一个', '这个', '需要']);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function haystack(info: McpToolInfo): string {
  return `${info.name} ${info.server} ${info.originalName} ${info.description}`.toLowerCase();
}

/** 返回按相关度排序的 MCP 工具全名 */
export function matchMcpTools(text: string, infos: McpToolInfo[]): string[] {
  if (!text.trim() || infos.length === 0) return [];
  const lower = text.toLowerCase();
  const words = tokens(text);

  const scored = infos.map((info) => {
    const hay = haystack(info);
    let score = 0;
    if (lower.includes(info.server.toLowerCase())) score += 3;
    for (const word of words) {
      if (hay.includes(word)) score += 2;
      if (info.originalName.toLowerCase() === word) score += 3;
    }
    for (const keywords of Object.values(CAPABILITIES)) {
      if (keywords.some((keyword) => lower.includes(keyword))) {
        const matches = keywords.filter((keyword) => hay.includes(keyword)).length;
        if (matches > 0) score += 2 + Math.min(matches, 2);
      }
    }
    return { info, score };
  });

  return scored
    .filter((item) => item.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8)
    .map((item) => item.info.name);
}

export function resolveNodeMcpTools(node: TaskNode, brief: string, infos: McpToolInfo[]): string[] {
  if (Array.isArray(node.mcpTools)) return node.mcpTools;
  if (node.role && Array.isArray(node.role.mcpTools)) return node.role.mcpTools;
  return matchMcpTools(`${brief}\n${node.title}\n${node.instruction}`, infos);
}

/** 给 UI 的人话说明：为什么选/没选 */
export function describeMcpSelection(names: string[], infos: McpToolInfo[]): string {
  if (names.length === 0) return '未匹配到 MCP 工具';
  return names
    .map((name) => infos.find((info) => info.name === name)?.name ?? name)
    .join('、');
}
