/**
 * 原生插件：模型适配器。
 *
 * 迁移第一阶段先把 CLI 里的 createAdapter 逻辑搬进来，通过 service 暴露；
 * 后续 P2 再把 openai/mock 真正拆成独立入口。
 */

import { demoResponder, MockAdapter } from './mock.ts';
import { OpenAiAdapter } from './openai.ts';
import { AnthropicAdapter } from './anthropic.ts';
import { GeminiAdapter } from './gemini.ts';
import { loadProviders, resolveProvider } from './providers.ts';
import type { LlmAdapter } from '../../../kernel/events.ts';
import type { HarnessProfile } from '../presets/profile.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export interface LlmCreateOptions {
  mock: boolean;
  /** 工作区根，用于读取 .harness/providers.json */
  cwd?: string;
}

export function createLlmAdapter(
  options: LlmCreateOptions,
  profile?: HarnessProfile,
): LlmAdapter {
  if (options.mock) return new MockAdapter(demoResponder);
  const cwd = options.cwd ?? process.env.HARNESS_WORKSPACE ?? process.cwd();
  const resolved = resolveProvider(loadProviders(cwd), profile);  if (resolved.kind === 'anthropic') {
    return new AnthropicAdapter({ apiKey: resolved.apiKey, baseUrl: resolved.baseUrl, headers: resolved.headers });
  }
  if (resolved.kind === 'gemini') {
    return new GeminiAdapter({ apiKey: resolved.apiKey, baseUrl: resolved.baseUrl, headers: resolved.headers });
  }
  return new OpenAiAdapter({
    apiKey: resolved.apiKey,
    baseUrl: resolved.baseUrl,
    id: resolved.id,
    allowNoKey: resolved.allowNoKey === true,
    headers: resolved.headers,
  });
}

export default {
  id: 'llm',
  setup(ctx: PluginContext) {
    ctx.provide('llm.create', createLlmAdapter);
  },
};
