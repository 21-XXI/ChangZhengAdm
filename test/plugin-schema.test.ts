import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePluginConfig } from '../src/kernel/plugin/schema.ts';

const schema = {
  type: 'object' as const,
  properties: {
    mode: { type: 'string' as const, enum: ['fast', 'safe'] },
    retries: { type: 'integer' as const },
    verbose: { type: 'boolean' as const },
  },
  required: ['mode'],
};

test('插件配置 schema：必填、类型、枚举', () => {
  assert.deepEqual(validatePluginConfig(schema, { mode: 'fast', retries: 2, verbose: true }), {
    mode: 'fast',
    retries: 2,
    verbose: true,
  });
  assert.throws(() => validatePluginConfig(schema, { retries: 1 }), /缺少必填配置：mode/);
  assert.throws(() => validatePluginConfig(schema, { mode: 'fast', retries: 1.5 }), /retries 必须是整数/);
  assert.throws(() => validatePluginConfig(schema, { mode: 'fast', verbose: 'yes' }), /verbose 必须是 boolean/);
  assert.throws(() => validatePluginConfig(schema, { mode: 'other' }), /mode 必须是/);
  assert.throws(() => validatePluginConfig(schema, []), /配置必须是对象/);
});
