import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PluginHost, resolvePluginOrder } from '../src/kernel/plugin/host.ts';
import { loadPluginEntries, loadPluginEntry, loadPluginManifests, mergePluginManifests, readPluginConfig } from '../src/kernel/plugin/manifest.ts';
import type { HarnessPlugin, PluginEntry, PluginManifest } from '../src/kernel/plugin/types.ts';
import { defineTool } from '../src/kernel/tools/registry.ts';

const root = join(process.cwd(), '.harness', 'test-plugins');
mkdirSync(root, { recursive: true });

function entry(
  id: string,
  setup: HarnessPlugin['setup'],
  overrides: Partial<PluginManifest> = {},
): PluginEntry {
  return {
    manifest: { id, ...overrides },
    plugin: { id, setup },
  };
}

const tool = (name: string) => defineTool({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  run: async () => ({ ok: true }),
});

test('插件宿主：依赖排序、注册、卸载逆序撤销', async () => {
  const log: string[] = [];
  const order: string[] = [];
  const host = new PluginHost({
    logger: () => {},
    plugins: [
      entry('b', (ctx) => {
        assert.equal(ctx.service<number>('a.value'), 1);
        ctx.provide('b.value', 2);
        ctx.tools.register(tool('b_tool'));
        ctx.modes.register({ id: 'mode-b' });
        order.push('b');
      }, { requires: ['a'] }),
      entry('a', (ctx) => {
        ctx.provide('a.value', 1);
        ctx.tools.register(tool('a_tool'));
        ctx.prompt.section({ name: 'a', order: 1, text: 'hello' });
        order.push('a');
      }),
    ],
  });

  await host.load();
  assert.deepEqual(order, ['a', 'b'], '依赖必须排在前面');
  assert.deepEqual(host.loadedIds, ['a', 'b']);
  assert.equal(host.service('b.value'), 2);
  assert.deepEqual([...host.state.tools.keys()], ['a_tool', 'b_tool']);
  assert.deepEqual([...host.state.modes.keys()], ['mode-b']);
  assert.equal(host.state.prompt.length, 1);

  await host.dispose();
  assert.deepEqual(host.loadedIds, []);
  assert.equal(host.state.tools.size, 0, '卸载后工具必须撤销');
  assert.equal(host.state.modes.size, 0);
  assert.equal(host.state.prompt.length, 0);
  assert.equal(host.state.services.size, 0);
});

test('基础插件：required 不能被清单禁用', () => {
  assert.throws(
    () => resolvePluginOrder([{ id: 'tools', required: true, enabled: false }]),
    /基础插件不能禁用：tools/,
  );
});

test('禁用插件：不实例化，也不允许被依赖', async () => {
  let ran = false;
  const disabled = entry('off', () => { ran = true; }, { enabled: false });
  const host = new PluginHost({ logger: () => {}, plugins: [disabled] });
  await host.load();
  assert.equal(ran, false);
  assert.deepEqual(host.loadedIds, []);

  const dependent = entry('needs', () => {}, { requires: ['off'] });
  await assert.rejects(
    () => new PluginHost({ logger: () => {}, plugins: [disabled, dependent] }).load(),
    /依赖已禁用的插件/,
  );
});

test('依赖错误：缺失 / 成环 / 重复 id', () => {
  assert.throws(
    () => resolvePluginOrder([{ id: 'a', requires: ['missing'] }]),
    /依赖不存在的插件/,
  );
  assert.throws(
    () => resolvePluginOrder([
      { id: 'a', requires: ['b'] },
      { id: 'b', requires: ['a'] },
    ]),
    /依赖成环/,
  );
  assert.throws(
    () => resolvePluginOrder([{ id: 'a' }, { id: 'a' }]),
    /插件 id 重复/,
  );
});

test('注册冲突：同名工具、同名服务、同路由', async () => {
  await assert.rejects(
    () => new PluginHost({
      logger: () => {},
      plugins: [
        entry('a', (ctx) => { ctx.tools.register(tool('same')); }),
        entry('b', (ctx) => { ctx.tools.register(tool('same')); }),
      ],
    }).load(),
    /tool 已注册/,
  );

  await assert.rejects(
    () => new PluginHost({
      logger: () => {},
      plugins: [
        entry('a', (ctx) => { ctx.provide('svc', 1); }),
        entry('b', (ctx) => { ctx.provide('svc', 2); }),
      ],
    }).load(),
    /service 已注册/,
  );

  await assert.rejects(
    () => new PluginHost({
      logger: () => {},
      plugins: [
        entry('a', (ctx) => { ctx.web.route({ method: 'GET', path: '/x', handler: () => {} }); }),
        entry('b', (ctx) => { ctx.web.route({ method: 'GET', path: '/x', handler: () => {} }); }),
      ],
    }).load(),
    /route 已注册/,
  );
});

test('setup 失败：已注册的 effect 回滚，不留半截插件', async () => {
  const host = new PluginHost({
    logger: () => {},
    plugins: [
      entry('bad', (ctx) => {
        ctx.provide('bad.service', true);
        ctx.tools.register(tool('bad_tool'));
        throw new Error('boom');
      }),
    ],
  });
  await assert.rejects(() => host.load(), /boom/);
  assert.deepEqual(host.loadedIds, []);
  assert.equal(host.state.services.size, 0);
  assert.equal(host.state.tools.size, 0);
});

test('清单覆盖：根目录内置 + .harness 按 id 覆盖，新插件追加', () => {
  const merged = mergePluginManifests(
    [
      { id: 'a', entry: 'plugins/a.ts', enabled: true, config: { x: 1 } },
      { id: 'b', entry: 'plugins/b.ts' },
    ],
    [
      { id: 'a', enabled: false, config: { y: 2 } },
      { id: 'c', entry: 'c.ts' },
    ],
  );
  assert.equal(merged.length, 3);
  const a = merged.find((item) => item.id === 'a')!;
  assert.equal(a.enabled, false);
  assert.deepEqual(a.config, { x: 1, y: 2 }, 'config 是浅合并，不是整条替换');
  assert.equal(a.entry, 'plugins/a.ts', 'entry 默认继承');
  assert.ok(merged.some((item) => item.id === 'c'));
});

test('清单文件：缺失返回空，非法 JSON 报错，entry 相对清单目录', async () => {
  const dir = mkdtempSync(join(root, 'cfg-'));
  assert.deepEqual(readPluginConfig(join(dir, 'none.json')).plugins, []);

  writeFileSync(join(dir, 'bad.json'), '{', 'utf8');
  assert.throws(() => readPluginConfig(join(dir, 'bad.json')), /不是合法 JSON/);

  const builtinDir = join(dir, 'builtin');
  const workspaceDir = join(dir, 'ws');
  mkdirSync(join(builtinDir, 'plugins', 'p'), { recursive: true });
  mkdirSync(join(workspaceDir, '.harness'), { recursive: true });
  writeFileSync(join(builtinDir, 'plugins.json'), JSON.stringify({
    plugins: [{ id: 'p', entry: 'plugins/p/index.mjs' }],
  }), 'utf8');
  writeFileSync(join(workspaceDir, '.harness', 'plugins.json'), JSON.stringify({
    plugins: [{ id: 'p', enabled: false }],
  }), 'utf8');
  const manifests = loadPluginManifests({ root: builtinDir, workspace: workspaceDir });
  assert.equal(manifests[0].enabled, false);

  const pluginFile = join(builtinDir, 'plugins', 'p', 'index.mjs');
  writeFileSync(pluginFile, `export default { id: 'p', async setup(ctx) { ctx.provide('p.ready', true); } };\n`, 'utf8');
  const loaded = await loadPluginEntry({ ...manifests[0], enabled: true }, { root: builtinDir });
  const host = new PluginHost({ logger: () => {}, plugins: [loaded] });
  await host.load();
  assert.equal(host.service('p.ready'), true);
  await host.dispose();
});

test('内置清单：根 plugins.json 能加载基础插件并提供服务', async () => {
  const manifests = loadPluginManifests({ root: process.cwd() });
  assert.ok(manifests.some((item) => item.id === 'core'));
  assert.ok(manifests.some((item) => item.id === 'workflow'));
  assert.ok(manifests.some((item) => item.id === 'mcp'));
  assert.ok(manifests.some((item) => item.id === 'web'));

  const entries = await loadPluginEntries(manifests, { root: process.cwd() });
  const host = new PluginHost({ logger: () => {}, plugins: entries });
  await host.load();
  assert.ok(host.service('agents'));
  assert.ok(host.service('tools.build'));
  assert.ok(host.service('llm.create'));
  assert.ok(host.service('sandbox.create'));
  assert.ok(host.service('modes'));
  assert.ok(host.service('orchestrator'));
  assert.ok(host.service('mcp'));
  assert.ok(host.service('ptc.create'));
  assert.ok(host.service('ask.create'));
  assert.ok(host.service('memory.store'), '记忆插件随清单加载');
  assert.deepEqual([...host.state.modes.keys()].sort(), ['long-horizon', 'ptc'], '标准模式由原生兜底，不注册成插件');
  await host.dispose();
  assert.equal(host.service('agents'), undefined, '禁用/卸载后服务应消失');
});

test('插件入口不能越出清单目录', async () => {
  await assert.rejects(
    () => loadPluginEntry({ id: 'x', entry: '../outside.ts' }, { root }),
    /越出插件目录/,
  );
});

