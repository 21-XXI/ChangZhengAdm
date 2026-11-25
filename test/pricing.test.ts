import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { costOf, loadPricing, priceFor } from '../src/kernel/pricing.ts';

const root = join(process.cwd(), '.harness', 'test-pricing');
mkdirSync(root, { recursive: true });

test('定价：文件精确/前缀匹配，坏配置忽略', () => {
  const dir = mkdtempSync(join(root, 'p-'));
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(
    join(dir, '.harness', 'pricing.json'),
    JSON.stringify({
      default: { inputPerMillion: 1, outputPerMillion: 2 },
      models: {
        'deepseek-flash': { inputPerMillion: 0.1, outputPerMillion: 0.2 },
        'deepseek': { inputPerMillion: 0.5, outputPerMillion: 0.5 },
        bad: { inputPerMillion: -1, outputPerMillion: 2 },
      },
    }),
    'utf8',
  );
  const table = loadPricing(dir, {});
  assert.equal(priceFor(table, 'deepseek-flash')?.inputPerMillion, 0.1);
  assert.equal(priceFor(table, 'deepseek-chat')?.inputPerMillion, 0.5, '前缀匹配');
  assert.equal(priceFor(table, 'unknown-model')?.inputPerMillion, 1, '回退 default');
  assert.equal(table.models.bad, undefined, '负价格应被忽略');

  const cost = costOf(table, 'deepseek-flash', { input: 1_000_000, output: 1_000_000 });
  assert.equal(cost.usd, 0.3);
  assert.equal(cost.inputUsd, 0.1);
  assert.equal(cost.outputUsd, 0.2);
});

test('定价：环境变量兜底；无价格返回 null 而不是 0', () => {
  const dir = mkdtempSync(join(root, 'env-'));
  const table = loadPricing(dir, { HARNESS_PRICE_INPUT_PER_M: '3', HARNESS_PRICE_OUTPUT_PER_M: '6' } as NodeJS.ProcessEnv);
  assert.equal(costOf(table, 'whatever', { input: 1_000_000, output: 0 }).usd, 3);

  const empty = loadPricing(dir, {} as NodeJS.ProcessEnv);
  assert.equal(costOf(empty, 'whatever', { input: 100, output: 100 }).usd, null);
});
