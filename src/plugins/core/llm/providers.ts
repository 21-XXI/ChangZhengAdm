/**
 * 供应商配置：把“用哪个协议、哪个 baseUrl、从哪个环境变量取 key”收在一处。
 *
 * 文件：<workspace>/.harness/providers.json
 * - providers 是 id → 配置的对象；内置供应商作为默认值，文件按字段覆盖。
 * - 密钥只存环境变量名，绝不写进文件/日志。
 * - 兼容旧配置：没有 providers.json 时仍按 HARNESS_API_KEY/OPENAI_API_KEY + DeepSeek/OpenAI 地址工作。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import type { HarnessProfile } from '../presets/profile.ts';

export type ProviderKind = 'openai' | 'anthropic' | 'gemini';

export interface ProviderModelInfo {
  contextWindow?: number;
}

export interface ProviderConfig {
  /** 显示名，默认 id */
  title?: string;
  /** 协议；local 也走 openai 协议，但允许没有 key */
  kind: ProviderKind;
  baseUrl: string;
  /** 密钥环境变量名；空表示不需要 key（本地） */
  apiKeyEnv?: string;
  /** 额外请求头（值可包含 ${ENV} 引用，不记录到日志） */
  headers?: Record<string, string>;
  models?: Record<string, ProviderModelInfo>;
  /** 没有 key 是否允许（本地端点） */
  allowNoKey?: boolean;
}

export interface ProvidersFile {
  version: 1;
  defaultProvider?: string;
  providers: Record<string, ProviderConfig>;
}

export interface ResolvedProvider {
  id: string;
  title: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  headers: Record<string, string>;
  model: string;
  contextWindow?: number;
  allowNoKey?: boolean;
}

export const BUILTIN_PROVIDERS: Record<string, ProviderConfig> = {
  deepseek: {
    title: 'DeepSeek',
    kind: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    models: { 'deepseek-chat': { contextWindow: 64_000 } },
  },
  openai: {
    title: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  anthropic: {
    title: 'Anthropic',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    apiKeyEnv: 'ANTHROPIC_API_KEY',
    models: { 'claude-sonnet-4-5': { contextWindow: 200_000 } },
  },
  gemini: {
    title: 'Google Gemini',
    kind: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    apiKeyEnv: 'GEMINI_API_KEY',
    models: { 'gemini-2.5-pro': { contextWindow: 1_000_000 } },
  },
  local: {
    title: '本地 / 自托管',
    kind: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
    apiKeyEnv: '',
    allowNoKey: true,
  },
  opencode: {
    title: 'OpenCode Zen',
    kind: 'openai',
    baseUrl: 'https://opencode.ai/zen/v1',
    apiKeyEnv: 'OPENCODE_API_KEY',
  },
  qwen: {
    title: 'Qwen / 百炼',
    kind: 'openai',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    models: { 'qwen3-coder-plus': { contextWindow: 256_000 } },
  },
  doubao: {
    title: '豆包 / 火山方舟',
    kind: 'openai',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    apiKeyEnv: 'ARK_API_KEY',
  },
};

function validBaseUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return value.replace(/\/$/, '');
  } catch {
    return null;
  }
}

function normalizeProvider(id: string, input: unknown): ProviderConfig | null {
  if (!input || typeof input !== 'object') return null;
  const raw = input as Record<string, unknown>;
  const kind: ProviderKind = raw.kind === 'anthropic' || raw.kind === 'gemini' ? raw.kind : 'openai';
  const baseUrl = validBaseUrl(raw.baseUrl);
  if (!baseUrl) {
    throw new HarnessError('PROVIDER_INVALID', `供应商 ${id} 缺少合法的 baseUrl`);
  }
  const headers: Record<string, string> = {};
  if (raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)) {
    for (const [key, value] of Object.entries(raw.headers as Record<string, unknown>)) {
      if (typeof value === 'string') headers[key] = value;
    }
  }
  const models: Record<string, ProviderModelInfo> = {};
  if (raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
    for (const [model, info] of Object.entries(raw.models as Record<string, unknown>)) {
      const window = Number((info as { contextWindow?: unknown })?.contextWindow);
      models[model] = Number.isFinite(window) && window > 0 ? { contextWindow: window } : {};
    }
  }
  return {
    title: typeof raw.title === 'string' ? raw.title : id,
    kind,
    baseUrl,
    apiKeyEnv: typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv : undefined,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    models: Object.keys(models).length > 0 ? models : undefined,
    allowNoKey: raw.allowNoKey === true,
  };
}

export function loadProviders(cwd: string, env: NodeJS.ProcessEnv = process.env): ProvidersFile {
  const file = join(cwd, '.harness', 'providers.json');
  const providers: Record<string, ProviderConfig> = {};
  for (const [id, config] of Object.entries(BUILTIN_PROVIDERS)) {
    providers[id] = { ...config, headers: config.headers ? { ...config.headers } : undefined, models: config.models ? { ...config.models } : undefined };
  }
  let defaultProvider: string | undefined;
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (typeof raw.defaultProvider === 'string') defaultProvider = raw.defaultProvider;
      if (raw.providers && typeof raw.providers === 'object' && !Array.isArray(raw.providers)) {
        for (const [id, value] of Object.entries(raw.providers as Record<string, unknown>)) {
          if (!/^[a-z][a-z0-9._-]*$/i.test(id)) {
            throw new HarnessError('PROVIDER_INVALID', `供应商 id 不合法：${id}`);
          }
          const normalized = normalizeProvider(id, value);
          if (normalized) {
            const base = providers[id];
            providers[id] = { ...base, ...normalized, models: normalized.models ?? base?.models };
          }
        }
      }
    } catch (error) {
      if (error instanceof HarnessError) throw error;
      // 坏文件回退内置配置，不让启动失败
    }
  }
  return { version: 1, defaultProvider, providers };
}

function expandHeaders(headers: Record<string, string> | undefined, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    out[key] = value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => env[name] ?? '');
  }
  return out;
}

export function resolveProvider(
  table: ProvidersFile,
  profile: HarnessProfile | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedProvider {
  const requested = profile?.model.provider;
  const baseUrlOverride = profile?.model.baseUrl ?? env.HARNESS_BASE_URL;
  const providerId = requested ?? table.defaultProvider ?? 'deepseek';
  const builtin = table.providers[providerId];

  // 显式 baseUrl：允许不配置供应商，直接用自定义端点
  if (!builtin && baseUrlOverride) {
    const apiKey = (profile?.model.apiKeyEnv ? env[profile.model.apiKeyEnv] : undefined)
      ?? env.HARNESS_API_KEY
      ?? env.OPENAI_API_KEY
      ?? '';
    if (!apiKey) {
      throw new HarnessError('MISSING_API_KEY', `缺少 API key：设置 ${profile?.model.apiKeyEnv ?? 'HARNESS_API_KEY'}`);
    }
    return {
      id: providerId,
      title: providerId,
      kind: 'openai',
      baseUrl: baseUrlOverride.replace(/\/$/, ''),
      apiKey,
      headers: {},
      model: profile?.model.model ?? '',
    };
  }

  if (!builtin) {
    throw new HarnessError('PROVIDER_UNKNOWN', `未知供应商：${providerId}（检查 .harness/providers.json）`);
  }

  const config: ProviderConfig = {
    ...builtin,
    ...(baseUrlOverride ? { baseUrl: baseUrlOverride.replace(/\/$/, '') } : {}),
  };
  const keyEnv = profile?.model.apiKeyEnv || config.apiKeyEnv;
  const fallbackKey = env.HARNESS_API_KEY ?? (config.kind === 'openai' ? env.OPENAI_API_KEY : undefined) ?? '';
  const apiKey = (keyEnv ? (env[keyEnv] ?? '') : '') || fallbackKey;
  if (!apiKey && !config.allowNoKey) {
    throw new HarnessError(
      'MISSING_API_KEY',
      `缺少 API key：设置 ${keyEnv || 'HARNESS_API_KEY'}（供应商 ${providerId}）`,
    );
  }
  const model = profile?.model.model ?? '';
  return {
    id: providerId,
    title: config.title ?? providerId,
    kind: config.kind,
    baseUrl: config.baseUrl.replace(/\/$/, ''),
    apiKey,
    headers: expandHeaders(config.headers, env),
    model,
    contextWindow: config.models?.[model]?.contextWindow,
    allowNoKey: config.allowNoKey,
  };
}
