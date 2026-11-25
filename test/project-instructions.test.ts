import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readProjectInstructions } from '../src/kernel/prompt/project.ts';
import { buildSystemPrompt } from '../src/kernel/prompt/sections.ts';

const root = join(process.cwd(), '.harness', 'test-project-instructions');
mkdirSync(root, { recursive: true });

function tempDir(): string {
  return mkdtempSync(join(root, 'p-'));
}

test('项目约定：AGENTS.md 与 .harness/instructions.md 都读进来', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'AGENTS.md'), '用 pnpm，不用 npm。\n', 'utf8');
  mkdirSync(join(dir, '.harness'), { recursive: true });
  writeFileSync(join(dir, '.harness', 'instructions.md'), '测试命令是 pnpm test。\n', 'utf8');

  const text = readProjectInstructions(dir);
  assert.ok(text);
  assert.match(text!, /^## 项目约定/);
  assert.match(text!, /AGENTS\.md/);
  assert.match(text!, /pnpm test/);
});

test('项目约定：没有文件返回 null；超长截断', () => {
  assert.equal(readProjectInstructions(tempDir()), null);

  const dir = tempDir();
  writeFileSync(join(dir, 'AGENTS.md'), 'x'.repeat(5000), 'utf8');
  const text = readProjectInstructions(dir, { maxBytes: 1000 });
  assert.ok(text);
  assert.ok(text!.length < 1300, `截断后不应超过上限太多：${text!.length}`);
  assert.match(text!, /已截断/);
});

test('项目约定：进入 buildSystemPrompt 的稳定前缀', () => {
  const text = buildSystemPrompt({
    cwd: '/tmp/project',
    model: 'mock',
    toolNames: ['read'],
    sessionCreatedAt: '2026-01-01T00:00:00.000Z',
    extraSections: [{ name: 'project-instructions', order: 40, text: '## 项目约定\n- 先跑 pnpm test' }],
  });
  assert.match(text, /先跑 pnpm test/);
});
