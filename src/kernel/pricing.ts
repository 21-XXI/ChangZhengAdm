/**
 * 成本定价：按模型查“每百万 token 美元价”，把 usage 折算成成本。
 *
 * 价格不写死在代码里（会过期）：优先读 <workspace>/.harness/pricing.json，
 * 其次用 HARNESS_PRICE_INPUT_PER_M / HARNESS_PRICE_OUTPUT_PER_M 作为全局默认。
 * 没有价格时返回 null，绝不假装成本是 0。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface PricingTable {
  default?: ModelPrice;
  models: Record<string, ModelPrice>;
}

export interface CostBreakdown {
  /** 没有匹配价格时为 null */
  usd: number | null;
  inputUsd: number;
  outputUsd: number;
  price?: ModelPrice;
}

function validPrice(value: unknown): ModelPrice | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const input = Number(record.inputPerMillion);
  const output = Number(record.outputPerMillion);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return null;
  return { inputPerMillion: input, outputPerMillion: output };
}

export function loadPricing(cwd: string, env: NodeJS.ProcessEnv = process.env): PricingTable {
  const table: PricingTable = { models: {} };
  const file = join(cwd, '.harness', 'pricing.json');
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      const fallback = validPrice(raw.default);
      if (fallback) table.default = fallback;
      if (raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)) {
        for (const [model, value] of Object.entries(raw.models as Record<string, unknown>)) {
          const price = validPrice(value);
          if (price) table.models[model] = price;
        }
      }
    } catch {
      // 坏配置当作没有，不能因为定价文件拖垮启动
    }
  }
  if (!table.default) {
    const input = Number(env.HARNESS_PRICE_INPUT_PER_M);
    const output = Number(env.HARNESS_PRICE_OUTPUT_PER_M);
    if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) {
      table.default = { inputPerMillion: input, outputPerMillion: output };
    }
  }
  return table;
}

/** 精确匹配优先；其次最长前缀（例如 deepseek-chat-* 命中 deepseek-chat）；最后 default */
export function priceFor(table: PricingTable, model: string): ModelPrice | null {
  if (!model) return table.default ?? null;
  if (table.models[model]) return table.models[model];
  const candidates = Object.keys(table.models)
    .filter((key) => key && model.startsWith(key))
    .sort((a, b) => b.length - a.length);
  if (candidates.length > 0) return table.models[candidates[0]];
  return table.default ?? null;
}

export function costOf(table: PricingTable, model: string, usage: { input: number; output: number }): CostBreakdown {
  const price = priceFor(table, model);
  if (!price) return { usd: null, inputUsd: 0, outputUsd: 0 };
  const inputUsd = (usage.input / 1_000_000) * price.inputPerMillion;
  const outputUsd = (usage.output / 1_000_000) * price.outputPerMillion;
  return {
    usd: Math.round((inputUsd + outputUsd) * 1_000_000) / 1_000_000,
    inputUsd: Math.round(inputUsd * 1_000_000) / 1_000_000,
    outputUsd: Math.round(outputUsd * 1_000_000) / 1_000_000,
    price,
  };
}
