/**
 * 极简配置 schema：只支持插件设置页真正需要的 object/properties/required/type。
 * 不追求完整 JSON Schema；够用、可报错、不引入依赖。
 */

import { HarnessError } from '../ids.ts';

export interface ConfigProperty {
  type?: 'string' | 'number' | 'boolean' | 'integer';
  description?: string;
  default?: unknown;
  enum?: unknown[];
}

export interface ConfigSchema {
  type?: 'object';
  properties?: Record<string, ConfigProperty>;
  required?: string[];
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

export function validatePluginConfig(
  schema: ConfigSchema | undefined,
  input: unknown,
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', '插件配置必须是对象');
  }
  const config = input as Record<string, unknown>;
  if (!schema || !schema.properties) return config;
  for (const key of schema.required ?? []) {
    if (config[key] === undefined) {
      throw new HarnessError('PLUGIN_CONFIG_INVALID', `缺少必填配置：${key}`);
    }
  }
  for (const [key, value] of Object.entries(config)) {
    const property = schema.properties[key];
    if (!property) continue;
    if (property.type === 'integer' && (!Number.isInteger(value))) {
      throw new HarnessError('PLUGIN_CONFIG_INVALID', `${key} 必须是整数`);
    }
    if (property.type && property.type !== 'integer' && typeOf(value) !== property.type) {
      throw new HarnessError('PLUGIN_CONFIG_INVALID', `${key} 必须是 ${property.type}`);
    }
    if (property.enum && !property.enum.includes(value)) {
      throw new HarnessError('PLUGIN_CONFIG_INVALID', `${key} 必须是 ${property.enum.join('/')} 之一`);
    }
  }
  return config;
}
