/**
 * 原生插件：模型适配器。
 *
 * 迁移第一阶段先把 CLI 里的 createAdapter 逻辑搬进来，通过 service 暴露；
 * 后续 P2 再把 openai/mock 真正拆成独立入口。
 */

import { demoResponder, MockAdapter } from './mock.ts';
import { OpenAiAdapter } from './openai.ts';
import type { LlmAdapter } from '../../../kernel/events.ts';
import { HarnessError } from '../../../kernel/ids.ts';
import type { HarnessProfile } from '../presets/profile.ts';
import type { PluginContext } from '../../../kernel/plugin/types.ts';

export interface LlmCreateOptions {
  mock: boolean;
}

export function createLlmAdapter(
  options: LlmCreateOptions,
  profile?: HarnessProfile,
): LlmAdapter {
  if (options.mock) return new MockAdapter(demoResponder);
  const fromProfile = profile?.model.apiKeyEnv ? process.env[profile.model.apiKeyEnv] : undefined;
  const apiKey = fromProfile ?? process.env.HARNESS_API_KEY ?? process.env.OPENAI_API_KEY ?? '';
  if (!apiKey) {
    throw new HarnessError(
      'MISSING_API_KEY',
      '缺少 API key：设置 HARNESS_API_KEY 或 OPENAI_API_KEY，或加 --mock 离线跑。',
    );
  }
  return new OpenAiAdapter({
    apiKey,
    baseUrl: profile?.model.baseUrl ?? process.env.HARNESS_BASE_URL ?? 'https://api.openai.com/v1',
  });
}

export default {
  id: 'llm',
  setup(ctx: PluginContext) {
    ctx.provide('llm.create', createLlmAdapter);
  },
};
