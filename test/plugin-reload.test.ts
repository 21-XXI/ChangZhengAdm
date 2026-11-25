import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PluginHost } from '../src/kernel/plugin/host.ts';
import type { HarnessPlugin, PluginEntry } from '../src/kernel/plugin/types.ts';

function plugin(id: string, value: string, fail = false): HarnessPlugin {
  return {
    id,
    async setup(ctx) {
      ctx.provide('svc', value);
      ctx.commands.register({ id: `cmd-${id}`, description: value, run: () => {} });
      if (fail) throw new Error(`${id} boom`);
    },
  };
}

test('插件热重载：换实现后服务/命令更新，旧注册被撤销', async () => {
  const entry: PluginEntry = { manifest: { id: 'demo', version: '1.0.0' }, plugin: plugin('demo', 'v1') };
  const host = new PluginHost({ plugins: [entry], logger: () => {} });
  await host.load();
  assert.equal(host.service('svc'), 'v1');
  assert.ok(host.state.commands.has('cmd-demo'));

  const reloaded = await host.reload('demo');
  assert.deepEqual(reloaded, [{ id: 'demo', state: 'loaded' }]);
  assert.equal(host.service('svc'), 'v1', '未提供 reload 回调时复用原实例');
  host.dispose();

  const host2 = new PluginHost({
    plugins: [{ manifest: { id: 'demo' }, plugin: plugin('demo', 'v1') }],
    logger: () => {},
    reload: async (manifest) => ({ manifest, plugin: plugin('demo', 'v2') }),
  });
  await host2.load();
  await host2.reload('demo');
  assert.equal(host2.service('svc'), 'v2', '重载应换成新实现');
  assert.equal(host2.state.commands.get('cmd-demo')?.description, 'v2');
  host2.dispose();
});

test('插件热重载失败：回退旧实例，状态标记 failed', async () => {
  const host = new PluginHost({
    plugins: [{ manifest: { id: 'demo' }, plugin: plugin('demo', 'v1') }],
    logger: () => {},
    reload: async (manifest) => ({ manifest, plugin: plugin('demo', 'broken', true) }),
  });
  await host.load();
  const results = await host.reload('demo');
  assert.equal(results[0].state, 'failed');
  assert.match(results[0].error ?? '', /boom/);
  assert.equal(host.service('svc'), 'v1', '失败后旧服务应恢复');
  assert.equal(host.status().find((item) => item.id === 'demo')?.state, 'failed');
  host.dispose();
});
