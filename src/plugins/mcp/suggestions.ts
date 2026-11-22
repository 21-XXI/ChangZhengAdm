/**
 * MCP 服务推荐目录：不是在线市场，只是一份"常见能力对应哪个服务"的清单。
 *
 * 用途有两个：
 * - 系统 agent 在 ask_user 里给出具体选项（下载哪个、替代什么、降级代价）；
 * - 配置台把候选服务显示成卡片，用户知道可以补什么。
 *
 * 目录本身不安装任何东西；写配置、重启服务必须由用户确认。
 */

export interface McpSuggestion {
  id: string;
  label: string;
  description: string;
  capabilities: string[];
  command: string;
  args: string[];
  note: string;
}

export const MCP_SUGGESTIONS: McpSuggestion[] = [
  {
    id: 'playwright',
    label: 'Playwright MCP',
    description: '浏览器自动化：打开页面、点击、截图、读取 DOM',
    capabilities: ['browser', 'web', 'screenshot', '浏览器', '网页', '截图', '前端测试'],
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    note: '需要本机可运行 npx；首次启动会拉取包。',
  },
  {
    id: 'github',
    label: 'GitHub MCP',
    description: '仓库、PR、issue、代码搜索',
    capabilities: ['github', 'pull request', 'issue', '仓库', '代码库', 'pr'],
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    note: '需要 GITHUB_TOKEN；只读还是可写取决于 token 权限。',
  },
  {
    id: 'sqlite',
    label: 'SQLite MCP',
    description: '对本地 SQLite 数据库做查询与结构查看',
    capabilities: ['sql', 'sqlite', 'database', '数据库', '查询'],
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sqlite', '--db', 'data.db'],
    note: '把 --db 换成实际数据库路径；写操作会受文件权限限制。',
  },
  {
    id: 'fetch',
    label: 'Fetch MCP',
    description: '抓取网页并转成可读文本',
    capabilities: ['fetch', 'http', 'url', '网页', '抓取', '下载'],
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-fetch'],
    note: '只做 HTTP 抓取，不执行页面脚本。',
  },
];

/** 按需求词匹配推荐；已安装的服务不再重复推荐。 */
export function suggestMcpServers(need: string, installed: string[] = []): McpSuggestion[] {
  const lower = need.toLowerCase();
  const installedSet = new Set(installed.map((name) => name.toLowerCase()));
  return MCP_SUGGESTIONS.filter((suggestion) => {
    if (installedSet.has(suggestion.id) || installedSet.has(suggestion.label.toLowerCase())) return false;
    return suggestion.capabilities.some((capability) => lower.includes(capability.toLowerCase()));
  }).slice(0, 4);
}

export function suggestionConfig(suggestion: McpSuggestion): string {
  return JSON.stringify(
    {
      servers: [
        {
          name: suggestion.id,
          command: suggestion.command,
          args: suggestion.args,
          approval: true,
        },
      ],
    },
    null,
    2,
  );
}
