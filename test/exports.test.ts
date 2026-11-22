import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  collectExportedFunctions,
  exportedFunctionMap,
  extractExportedFunctions,
  listSourceFiles,
  maskNonCode,
} from '../src/plugins/core/tools/exports.ts';

const names = (source: string): string[] => extractExportedFunctions(source).map((fn) => fn.exportedAs);

test('export function / async export function 都能识别', () => {
  const source = [
    'export function alpha(a: number): number {',
    '  return a;',
    '}',
    '',
    'export async function beta() {',
    '  return 1;',
    '}',
  ].join('\n');

  const fns = extractExportedFunctions(source);
  assert.deepEqual(fns.map((fn) => fn.exportedAs), ['alpha', 'beta']);
  assert.deepEqual(fns.map((fn) => fn.kind), ['decl', 'decl']);
  assert.deepEqual(fns.map((fn) => fn.line), [1, 5]);
  assert.equal(fns[0].async, false);
  assert.equal(fns[1].async, true);
});

test('签名跨行 + 对象类型参数 + 带括号的泛型默认值，仍能定位函数体', () => {
  const source = `
export function multiLine(
  options: { cwd: string; onDone?: (value: number) => void },
  list: Array<(x: string) => void> = [],
): { ok: boolean } {
  return { ok: true };
}

export async function withGeneric<T extends (v: string) => number = (v: string) => 0>(
  mapper: T,
): Promise<number> {
  return mapper('x');
}
`;
  assert.deepEqual(names(source), ['multiLine', 'withGeneric']);
});

test('注释、字符串、模板、正则里的 export function 不算数', () => {
  const source = [
    '// export function commented() {}',
    '/* export function blockCommented() {} */',
    'const doc = "export function inString() {}";',
    'const tpl = `export function inTemplate() {} ${"x"}`;',
    'const re = /export function inRegex\\(\\)/;',
    'export function real() {',
    '  return 1;',
    '}',
  ].join('\n');

  assert.deepEqual(names(source), ['real']);
});

test('模板字符串里的 ${...} 表达式不会被当成代码带偏（嵌套模板 + 三元）', () => {
  const source = [
    'export function renderList(items: string[], flag: boolean): string {',
    '  return `head ${items.map((item) => `- ${item}`).join("\\n")} tail` +',
    "    `${flag ? `on ${items.length}` : 'off'}`;",
    '}',
    '',
    'export const NOT_FUNCTION = `export function fake() {}`;',
    '',
    'export function after() {}',
  ].join('\n');

  assert.deepEqual(names(source), ['renderList', 'after']);
});

test('export { f } 只报函数，as 重命名保留两边名字', () => {
  const source = [
    'function one() {}',
    'function two() {}',
    'async function three() {}',
    'const four = () => 1;',
    'const five = async (x: number) => x;',
    'export const notFn = 1;',
    'export class NotFn {}',
    'export interface NotFnEither { a: string }',
    'export { one, two as segunda, three, four, five, notFn, NotFn };',
  ].join('\n');

  const fns = extractExportedFunctions(source);
  assert.deepEqual(
    fns.map((fn) => fn.exportedAs),
    ['one', 'segunda', 'three', 'four', 'five'],
  );
  assert.deepEqual(
    fns.map((fn) => fn.kind),
    ['list', 'list', 'list', 'list', 'list'],
  );
  assert.equal(fns[1].name, 'two');
  assert.equal(fns[1].line, 9);
});

test('重新导出（带 from）与纯类型导出不报', () => {
  const source = [
    'function local() {}',
    "export { local };",
    "export { something } from './other.ts';",
    "export * from './third.ts';",
    'export type { Shape } from "./shape.ts";',
  ].join('\n');

  assert.deepEqual(names(source), ['local']);
});

test('同一导出名只记一次；箭头/类/常量不冒充函数', () => {
  const source = [
    'export function dup() {}',
    'export { dup };',
    'export const arrow = () => {};',
    'export default function named() {}',
  ].join('\n');

  assert.deepEqual(names(source), ['dup']);
});

test('maskNonCode 保留长度与换行（行号不漂）', () => {
  const source = 'a\n// x\nexport function f() { return `s`; }';
  const masked = maskNonCode(source);
  assert.equal(masked.length, source.length);
  assert.equal(masked.split('\n').length, source.split('\n').length);
  assert.ok(!masked.includes('//'));
  assert.ok(!masked.includes('`'));
});

test('collectExportedFunctions 递归扫描 .ts/.tsx，跳过 node_modules 与点目录', () => {
  const tmpBase = join(process.cwd(), '.harness');
  mkdirSync(tmpBase, { recursive: true }); // 首次运行时 .harness 可能还不存在
  const root = mkdtempSync(join(tmpBase, 'test-exports-'));
  mkdirSync(join(root, 'core', 'prompt'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
  mkdirSync(join(root, '.hidden'), { recursive: true });

  writeFileSync(join(root, 'a.ts'), 'export function fromA() {}\n');
  writeFileSync(join(root, 'core', 'prompt', 'b.tsx'), 'export function fromB() {}\nexport const x = 1;\n');
  writeFileSync(join(root, 'core', 'notes.md'), 'export function fromMd() {}\n');
  writeFileSync(join(root, 'node_modules', 'dep', 'c.ts'), 'export function fromDep() {}\n');
  writeFileSync(join(root, '.hidden', 'd.ts'), 'export function fromHidden() {}\n');

  assert.deepEqual(exportedFunctionMap(root), {
    'a.ts': ['fromA'],
    'core/prompt/b.tsx': ['fromB'],
  });

  const entries = collectExportedFunctions(root);
  assert.deepEqual(entries.map((entry) => entry.file), ['a.ts', 'core/prompt/b.tsx']);

  const files = listSourceFiles(root).map((file) => file.replace(/\\/g, '/'));
  assert.equal(files.length, 2);
  assert.ok(files.every((file) => !file.includes('node_modules') && !file.includes('.hidden')));
});

test('真实仓库 src 下：已知文件的导出函数与源码一致', () => {
  const src = join(process.cwd(), 'src');
  const map = exportedFunctionMap(src);

  assert.deepEqual(map['kernel/ids.ts'], ['newId', 'nowIso', 'isAbortError']);
  assert.deepEqual(map['kernel/glob.ts'], ['globToRegExp', 'normalizeRelative', 'matchesAny']);
  assert.deepEqual(map['kernel/path.ts'], ['resolveInsideWorkspace']);
  assert.deepEqual(map['kernel/loop.ts'], ['runTurn']);
  assert.deepEqual(map['kernel/compact.ts'], ['planCompaction', 'compactSession']);
  assert.deepEqual(map['plugins/workflow/orchestrator/acceptance.ts'], [
    'shellArgv',
    'createSpawnRunner',
    'evaluateAcceptance',
    'renderAcceptanceResult',
  ]);
  assert.deepEqual(map['plugins/core/llm/openai.ts'], ['toOpenAiMessages']);
  assert.deepEqual(map['bench/run.ts'], ['summarize', 'runBench', 'renderReport']);

  // 类的构造器、接口方法不能混进来；导出总数应为正数
  const total = Object.values(map).reduce((sum, list) => sum + list.length, 0);
  assert.ok(total > 40, `导出函数总数偏少：${total}`);
  for (const [file, list] of Object.entries(map)) {
    assert.ok(list.every((name) => /^[A-Za-z_$][\w$]*$/.test(name)), `${file} 出现异常名字：${list.join(',')}`);
  }
});
