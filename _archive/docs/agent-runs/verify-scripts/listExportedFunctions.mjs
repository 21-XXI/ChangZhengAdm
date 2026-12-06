/**
 * 独立复核脚本：递归扫描 src 下 .ts/.tsx，列出每个模块导出的函数名。
 *
 * 与 src/tools/exports.ts 刻意**不共享代码**（那份是不受信任的产物），
 * 这里用朴素的"去注释 + 正则"，独立算出结果，供人工对账。
 *
 * 识别两种写法：
 *   1. `export [async] function name(...)`
 *   2. 本地 `function name` 配合 `export { ... name ... }`（不带 from）再导出
 *
 * 排除：.d.ts、node_modules、dist、带 `from` 的再导出、类型声明。
 * 输出：JSON `{ "相对/POSIX/路径.ts": ["fn", ...] }`（按路径排序，无导出的文件不列）。
 *
 * 用法：node verify/listExportedFunctions.mjs [root]   （默认 root = src）
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage']);
const EXTENSIONS = new Set(['.ts', '.tsx']);
const IDENT = '[A-Za-z_$][\\w$]*';

const EXPORT_FN_RE = new RegExp(`\\bexport\\s+(async\\s+)?function\\s+(${IDENT})`, 'g');
const LOCAL_FN_RE = new RegExp(`(?:^|[^\\w$.])function\\s+(${IDENT})`, 'g');
const EXPORT_LIST_RE = /(?:^|[^.\w$])export\s*\{([^}]*)\}/g;

/** 去掉注释与字符串内容（保留换行，行号不漂）。 */
function stripCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  while (i < n) {
    const c = source[i];
    const d = source[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && d === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += source.slice(i, stop).replace(/[^\n\r]/g, ' ');
      i = stop;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      // 跳过整个字面量（模板里的 ${} 一并视作非代码，对本任务足够）
      let j = i + 1;
      while (j < n) {
        if (source[j] === '\\') {
          j += 2;
          continue;
        }
        if (source[j] === c) break;
        j++;
      }
      const stop = Math.min(j + 1, n);
      out += source.slice(i, stop).replace(/[^\n\r]/g, ' ');
      i = stop;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const name of entries.sort()) {
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!name.startsWith('.') && !SKIP_DIRS.has(name)) walk(full, acc);
      continue;
    }
    const ext = extname(name);
    if (!EXTENSIONS.has(ext)) continue;
    if (name.endsWith('.d.ts') || name.endsWith('.d.tsx')) continue;
    acc.push(full);
  }
  return acc;
}

function analyze(source) {
  const code = stripCommentsAndStrings(source);
  const names = [];

  // 1) export [async] function name
  for (const m of code.matchAll(EXPORT_FN_RE)) names.push(m[2]);

  // 2) 本地 function name + export { ... name ... }（不带 from）
  const locals = new Set();
  for (const m of code.matchAll(LOCAL_FN_RE)) locals.add(m[1]);
  for (const m of code.matchAll(EXPORT_LIST_RE)) {
    const after = code.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (/^\s*from\b/.test(after)) continue; // 重新导出，不计
    for (const raw of (m[1] ?? '').split(',')) {
      const spec = raw.trim();
      if (!spec) continue;
      const parts = spec.split(/\s+as\s+/);
      const local = (parts[0] ?? '').trim();
      const exportedAs = (parts[1] ?? local).trim();
      if (!new RegExp(`^${IDENT}$`).test(local)) continue; // `type X` 之类
      if (!locals.has(local)) continue;
      names.push(exportedAs);
    }
  }

  return [...new Set(names)];
}

const root = process.argv[2] ?? 'src';
const files = walk(root, []);
const result = {};
for (const file of files) {
  const names = analyze(readFileSync(file, 'utf8'));
  if (names.length === 0) continue;
  result[relative(root, file).split(sep).join('/')] = names;
}
const sorted = {};
for (const key of Object.keys(result).sort()) sorted[key] = result[key];

process.stdout.write(`${JSON.stringify(sorted, null, 2)}\n`);
