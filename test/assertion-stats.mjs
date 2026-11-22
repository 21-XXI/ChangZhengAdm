// 递归扫描 test/ 下所有测试文件，统计 `assert.<method>(` 形式的断言调用次数。
// 输出 JSON 数组 [{ file, count }]，按 count 降序、count 相同则按文件名升序。
//
// 说明：
// - 注释暂不剔除（按需求“排除注释可先不做”），正则直接扫原文。
// - 只认 assert 的已知方法（与 test/ 实际用法一致），避免误匹配 `assert.foo(` 之类非断言。
// - 计数单位是“调用起点”，跨行调用只计一次（正则只看 `name(` 这一处）。
import { readdirSync, statSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE); // 工作目录根
const TEST_DIR = join(ROOT, 'test');

const METHODS = [
  'equal',
  'deepEqual',
  'ok',
  'match',
  'notEqual',
  'throws',
  'rejects',
  'strictEqual',
  'notDeepEqual',
  'doesNotThrow',
  'fail',
];
// \bassert\s*\.\s*(method)\s*\(  —— 支持 `assert . equal (` 这类空白写法
const PATTERN = new RegExp(
  `\\bassert\\s*\\.\\s*(${METHODS.join('|')})\\s*\\(`,
  'g',
);

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

/**
 * 递归列出 test 下所有测试文件（绝对路径）。
 * 只收文件名形如 *.test.ts / *.spec.ts / *.test.mjs 的源码，
 * 显式排除本脚本等工具文件（它们自身含正则和注释，会污染统计）。
 */
function listTestFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out; // 目录读不了就当不存在
  }
  for (const name of entries) {
    const full = join(dir, name);
    let isDir;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      if (!name.startsWith('.') && !SKIP_DIRS.has(name)) out.push(...listTestFiles(full));
    } else if (/\.(test|spec)\.[cm]?[jt]s$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** 统计一个文件里的断言调用次数。 */
function countAsserts(source) {
  let count = 0;
  for (const _ of source.matchAll(PATTERN)) count += 1;
  return count;
}

const items = listTestFiles(TEST_DIR).map((full) => ({
  file: `test/${relative(TEST_DIR, full).split(sep).join('/')}`,
  count: countAsserts(readFileSync(full, 'utf8')),
}));

items.sort((a, b) => b.count - a.count || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

process.stdout.write(JSON.stringify(items, null, 2) + '\n');
