/**
 * 装配测试：专门抓"模块都对，但没接上"这类问题。
 *
 * 这些断言看起来笨，但每一条都对应一次真实事故：
 * - profile.acceptance 在配置台能编辑却没人读
 * - exports 工具有实现却不在菜单里
 * - 工具目录与构建器各写一份 id，漂移了没人发现
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSections } from '../src/kernel/prompt/sections.ts';
import { TOOL_IDS, buildTools, toolCatalog } from '../src/plugins/core/presets/profile.ts';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { collectExportedFunctions } from '../src/plugins/core/tools/exports.ts';

function profileWith(include: HarnessProfile['tools']['include']): HarnessProfile {
  return {
    id: 'wiring',
    name: 'wiring',
    role: 'test',
    model: { provider: 'mock', model: 'mock' },
    tools: { include },
    scope: { read: ['**'], write: ['**'] },
  };
}

test('每个 ToolId 都能构造成工具，且名字与工具目录一致', () => {
  const catalog = new Map(toolCatalog().map((entry) => [entry.id, entry.name]));
  assert.equal(catalog.size, TOOL_IDS.length);

  for (const id of TOOL_IDS) {
    const tools = buildTools(profileWith([id]));
    assert.equal(tools.length, 1, `${id} 应该恰好构造出一个工具`);
    assert.equal(tools[0].name, catalog.get(id), `${id} 的名字与目录不一致`);
  }
});

test('工具目录与 TOOL_IDS 完全没有漂移（少一个或多一个都算）', () => {
  const ids = toolCatalog().map((entry) => entry.id).sort();
  assert.deepEqual(ids, [...TOOL_IDS].sort());
});

test('exports 工具真的能扫出导出函数（不是空壳）', () => {
  const entries = collectExportedFunctions('src/kernel');
  const ids = entries.find((entry) => entry.file.endsWith('ids.ts'));
  assert.ok(ids, '应扫到 core/ids.ts');
  assert.ok(ids.functions.some((fn) => fn.exportedAs === 'newId'));
});

test('agent.notes 会进系统提示词（Agent 页能编辑的字段不能当摆设）', () => {
  const sections = buildSections({
    cwd: process.cwd(),
    model: 'mock',
    toolNames: ['read'],
    sessionCreatedAt: '2026-01-01T00:00:00.000Z',
    roleNotes: '只负责跑测试，不要改源码。',
  });
  const notes = sections.find((section) => section.name === 'role-notes');
  assert.ok(notes, '应该有 role-notes 段');
  assert.match(notes.text, /只负责跑测试/);
});

