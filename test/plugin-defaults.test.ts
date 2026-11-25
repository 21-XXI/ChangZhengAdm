import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('外部 agent 是默认关闭的用户插件', () => {
  const file = join(import.meta.dirname, '..', 'plugins.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
    plugins: Array<{ id: string; enabled?: boolean; requires?: string[] }>;
  };
  const router = parsed.plugins.find((plugin) => plugin.id === 'agent-router');
  const consolePlugin = parsed.plugins.find((plugin) => plugin.id === 'external-console');
  assert.ok(router, 'agent-router 应存在于插件清单');
  assert.equal(router.enabled, false, 'agent-router 默认关闭');
  assert.ok(consolePlugin, 'external-console 应存在于插件清单');
  assert.equal(consolePlugin.enabled, false, 'external-console 默认关闭');
  assert.deepEqual(consolePlugin.requires, ['agent-router']);
});
