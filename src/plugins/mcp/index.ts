import { McpClient } from './client.ts';
import { connectMcpServers, loadMcpConfig } from './config.ts';
import { matchMcpTools, resolveNodeMcpTools } from './catalog.ts';
import { createSuggestMcpTool } from './mcp-suggest.ts';
import { registerMcpTools } from './registry.ts';
import { MCP_SUGGESTIONS, suggestMcpServers, suggestionConfig } from './suggestions.ts';
import type { PluginContext } from '../../kernel/plugin/types.ts';

export default {
  id: 'mcp',
  setup(ctx: PluginContext) {
    ctx.provide('mcp', {
      McpClient,
      loadMcpConfig,
      connectMcpServers,
      registerMcpTools,
      matchMcpTools,
      resolveNodeMcpTools,
      createSuggestMcpTool,
      MCP_SUGGESTIONS,
      suggestMcpServers,
      suggestionConfig,
    });
  },
};
