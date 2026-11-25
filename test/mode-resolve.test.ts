import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeRuntimeModes, runtimeModeView } from '../src/kernel/mode-resolve.ts';

const native = [
  { id: 'standard', label: '标准模式', prompt: '标准提示', addsTools: [] },
  { id: 'ptc', label: 'PTC', prompt: 'PTC 提示', addsTools: ['ptc'] },
];

test('模式视图：读取插件模式的 label / prompt / addsTools', () => {
  const view = runtimeModeView({ id: 'demo', label: '演示', prompt: '你是演示模式', addsTools: ['read', 'web_fetch', 3] });
  assert.deepEqual(view, { id: 'demo', label: '演示', prompt: '你是演示模式', addsTools: ['read', 'web_fetch'] });
  assert.equal(runtimeModeView({ id: '' }), null);
  assert.equal(runtimeModeView(null), null);
  assert.equal(runtimeModeView({ id: 'x' })?.label, 'x', '没有 label 时用 id 兜底');
});

test('模式合并：standard 永远可用，其余要插件注册；插件覆盖同 id', () => {
  const merged = mergeRuntimeModes(native, []);
  assert.deepEqual(merged.map((mode) => mode.id), ['standard'], '没有插件时只剩 standard');

  const withPlugins = mergeRuntimeModes(native, [
    { id: 'ptc', label: 'PTC 定制', prompt: '插件版 PTC', addsTools: ['ptc'] },
    { id: 'demo', label: '演示' },
  ]);
  assert.deepEqual(withPlugins.map((mode) => mode.id), ['standard', 'ptc', 'demo']);
  assert.equal(withPlugins.find((mode) => mode.id === 'ptc')?.label, 'PTC 定制', '插件同 id 覆盖内建');
  assert.equal(withPlugins.find((mode) => mode.id === 'ptc')?.prompt, '插件版 PTC');
  assert.equal(withPlugins.find((mode) => mode.id === 'demo')?.label, '演示');
});

test('模式合并：坏数据被忽略，不产生半截模式', () => {
  const merged = mergeRuntimeModes(native, [null, 'oops', { id: 42 }, { id: 'ok' }]);
  assert.deepEqual(merged.map((mode) => mode.id), ['standard', 'ok']);
});
