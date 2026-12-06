/**
 * 校验 `verify/exports.json` 与 `src` 下真实源码是否一致。
 *
 * 用法：
 *   node verify/check.mjs [exportsJson] [srcRoot]
 *   默认：exportsJson = verify/exports.json，srcRoot = src
 *
 * 三项断言（任一项失败 → 退出码 1，并打印差异）：
 *   1. exports.json 里列出的每个文件都真实存在于 src 下（不是目录、可读）。
 *   2. exports.json 里每个函数名都在对应文件中出现，且**相邻位置带 export 关键字**
 *      （`export function f`、`export async function f`、`export function* f`，
 *       以及 `export const f = (...) =>` / `export const f = (...) =>` 这类箭头函数导出）。
 *   3. 统计 src 下**声明了导出函数的文件个数**，与 exports.json 的键数比对。
 *
 * 「导出函数的文件」口径与 `verify/exports.json` 的来源保持一致：
 *   - 含 `export [async] function [*] name` 的文件；或
 *   - 含 `export const/let name[: T] = <箭头函数>` 的文件。
 * 注意本仓库确实存在 **只** 靠箭头函数导出的文件（`src/adapters/llm/mock.ts:32`
 * 的 `demoResponder`），若第 3 项只数 `export function` 就会把它误判成"多报文件"。
 *
 * 第 2 项为什么要求"相邻带 export"：光有名字出现不够——一个只在 JSDoc 注释里出现、
 * 或作为本地未导出函数出现的名字不该被当成导出。因此这里用与
 * `src/tools/exports.ts` 一致的词法遮罩（注释/字符串/模板/正则变成空格，换行保留），
 * 只在遮罩后的代码里找 `export` 关键字与函数名的相对位置。
 *
 * 本脚本不写文件、不联网、不改源码，只读 + 打印。被 import 时无副作用。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ 常量 */

/** 与 src/tools/exports.ts 的 listSourceFiles 保持一致：这些目录永远跳过。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const IDENT = '[A-Za-z_$][\\w$]*';

/** 扫描口径：只要 `.ts`，排除 `.d.ts`（类型声明不算函数声明）。 */
const isSourceFile = (name) => extname(name) === '.ts' && !name.endsWith('.d.ts');

const toPosix = (p) => p.split(sep).join('/');

/* ------------------------------------------------------------ 轻量词法遮罩 */

const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '\n']);

function prevMeaningfulChar(source, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (!/\s/.test(source[i])) return source[i];
  }
  return '\n';
}

/**
 * 把注释、字符串、模板文本、正则字面量替换成空格（`\n` / `\r` 保留，行号不漂），
 * 返回与原文等长的字符串。逻辑与 `src/tools/exports.ts:maskNonCode` 相同，
 * 这里内联一份：check.mjs 要能独立跑，不依赖 src 里可能被单方面改坏的实现。
 */
export function maskNonCode(source) {
  const chars = [...source];
  const n = chars.length;

  const blank = (from, to) => {
    for (let i = Math.max(0, from); i < to && i < n; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };

  const scanQuoted = (start, quote) => {
    let j = start + 1;
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === quote) return j;
      if (c === '\n' || c === '\r') return j; // 行内字符串未闭合，提前收手
      j++;
    }
    return n;
  };

  const scanTemplateExpr = (start) => {
    let depth = 1;
    let j = start;
    while (j < n) {
      const c = source[j];
      if (c === '/' && source[j + 1] === '/') {
        const end = source.indexOf('\n', j);
        j = end === -1 ? n : end;
        continue;
      }
      if (c === '/' && source[j + 1] === '*') {
        const end = source.indexOf('*/', j + 2);
        j = end === -1 ? n : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        j = scanQuoted(j, c) + 1;
        continue;
      }
      if (c === '`') {
        j = scanTemplate(j) + 1;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) return j;
      }
      j++;
    }
    return n;
  };

  function scanTemplate(start) {
    let j = start + 1;
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '`') return j;
      if (c === '$' && source[j + 1] === '{') {
        const close = scanTemplateExpr(j + 2);
        j = close >= n ? n : close + 1;
        continue;
      }
      j++;
    }
    return n;
  }

  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = scanQuoted(i, ch);
      blank(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (ch === '`') {
      const stop = scanTemplate(i);
      blank(i + 1, stop);
      i = stop + 1;
      continue;
    }
    if (ch === '/' && REGEX_AFTER.has(prevMeaningfulChar(source, i))) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = source[j];
        if (c === '\n' || c === '\r') break;
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        let k = j + 1;
        while (k < n && /[a-z]/i.test(source[k])) k++;
        blank(i + 1, j);
        i = k;
        continue;
      }
    }
    i++;
  }

  return chars.join('');
}

/* -------------------------------------------------------------- 源码事实 */

/** 收集 src 下所有 `.ts`（排除 `.d.ts`），返回绝对路径数组（排序保证稳定）。 */
function walkSources(dir, acc = []) {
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
      if (!name.startsWith('.') && !SKIP_DIRS.has(name)) walkSources(full, acc);
      continue;
    }
    if (isSourceFile(name)) acc.push(full);
  }
  return acc;
}

/**
 * 一个文件里所有「带 export 关键字的函数」的导出名，口径同 verify/exports.json：
 *   1. `export [async] function [*] name`
 *   2. `export const/let name[: T] = <箭头函数>`（`(a) =>` / `a =>` / `<T>(a) =>`）
 * 不含类、接口、类型、`export {}` 再导出、`export const X = 1`。
 */
export function declaredExportNames(masked) {
  const names = [];

  const fnRe = new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})`, 'g');
  for (const m of masked.matchAll(fnRe)) names.push(m[1]);

  // `export const f = (` / `= async (` / `= x =>` / `= <T>(` / `= async x =>`
  const arrowRe = new RegExp(
    `\\bexport\\s+(?:const|let)\\s+(${IDENT})\\s*(?::[^=;]+)?=\\s*(?:async\\s+)?(?:${IDENT}\\s*=>|(?:<[^>]*>\\s*)?\\()`,
    'g',
  );
  for (const m of masked.matchAll(arrowRe)) names.push(m[1]);

  return [...new Set(names)];
}

/**
 * 函数名是否在遮罩后的代码里以「相邻带 export 的声明」出现。
 * 相邻 = 同一语句里 `export` 与函数名之间只隔 `async` / `function` / `*` / `const` / `let` / `:` 类型 / `=`。
 */
export function hasExportedDeclaration(masked, fnName) {
  const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // export [async] function [*] fn
  const fnDecl = new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\b`);
  if (fnDecl.test(masked)) return true;

  // export const/let fn[: T] = <箭头函数形参>
  const arrowDecl = new RegExp(
    `\\bexport\\s+(?:const|let)\\s+${escaped}\\s*(?::[^=;]+)?=\\s*(?:async\\s+)?(?:${IDENT}\\s*=>|(?:<[^>]*>\\s*)?\\()`,
  );
  return arrowDecl.test(masked);
}

/* ------------------------------------------------------------------ 主流程 */

function readExportsJson(jsonPath) {
  const raw = readFileSync(jsonPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`exports.json 顶层必须是对象 { "相对路径.ts": ["fn", ...] }，实际是 ${Array.isArray(parsed) ? 'array' : typeof parsed}`);
  }
  for (const [file, names] of Object.entries(parsed)) {
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string')) {
      throw new Error(`exports.json 的 "${file}" 值必须是字符串数组`);
    }
  }
  return parsed;
}

/** 返回 { errors: string[], notes: string[] }。 */
export function check(argv, cwd = process.cwd()) {
  const jsonPath = resolve(cwd, argv[0] ?? 'verify/exports.json');
  const srcRoot = resolve(cwd, argv[1] ?? 'src');

  const errors = [];
  const notes = [];

  if (!existsSync(jsonPath)) {
    return { errors: [`找不到 exports.json：${toPosix(relative(cwd, jsonPath))}`], notes };
  }
  if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
    return { errors: [`找不到 src 目录：${toPosix(relative(cwd, srcRoot))}`], notes };
  }

  let declared;
  try {
    declared = readExportsJson(jsonPath);
  } catch (err) {
    return { errors: [`exports.json 解析失败：${err instanceof Error ? err.message : String(err)}`], notes };
  }

  /* --- 断言 1 + 2：逐文件、逐函数核对 --- */
  let fnTotal = 0;
  for (const file of Object.keys(declared).sort()) {
    const abs = resolve(srcRoot, file);

    // 1) 文件必须真实存在于 src 下（且是文件，不是目录）
    if (!existsSync(abs)) {
      errors.push(`[缺失文件] ${file}：src 下不存在（期望 ${toPosix(relative(cwd, abs))}）`);
      continue;
    }
    let st;
    try {
      st = statSync(abs);
    } catch (err) {
      errors.push(`[无法 stat] ${file}：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!st.isFile()) {
      errors.push(`[不是文件] ${file}：src 下该路径不是普通文件`);
      continue;
    }

    // 2) 每个函数名必须在该文件里以「相邻带 export 的声明」出现
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch (err) {
      errors.push(`[无法读取] ${file}：${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const masked = maskNonCode(source);
    const names = declared[file];
    fnTotal += names.length;
    const seen = new Set();
    for (const fn of names) {
      if (seen.has(fn)) errors.push(`[重复条目] ${file}：函数名 "${fn}" 在 exports.json 中重复出现`);
      seen.add(fn);
      if (!hasExportedDeclaration(masked, fn)) {
        errors.push(
          `[未导出] ${file}：找不到相邻带 export 的函数声明 "${fn}"（可能是注释/字符串里的同名、本地未导出函数、或已改名）`,
        );
      }
    }
  }

  /* --- 断言 3：真实「声明了导出函数的文件数」 vs exports.json 键数 --- */
  const srcFiles = walkSources(srcRoot);
  const actuallyDeclaring = new Map(); // 相对 POSIX 路径 → 该文件里的导出函数名
  for (const abs of srcFiles) {
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    const names = declaredExportNames(maskNonCode(source));
    if (names.length > 0) actuallyDeclaring.set(toPosix(relative(srcRoot, abs)), names);
  }

  const declaredFiles = new Set(Object.keys(declared));
  const actualFiles = new Set(actuallyDeclaring.keys());

  if (declaredFiles.size !== actualFiles.size) {
    errors.push(
      `[文件数不符] exports.json 有 ${declaredFiles.size} 个键，src 下声明了导出函数的文件有 ${actualFiles.size} 个`,
    );
  }

  // 无论数量是否相等，都把集合差异列出来——数量相等但内容不同的情况同样要暴露。
  const missing = [...actualFiles].filter((f) => !declaredFiles.has(f)).sort();
  const extra = [...declaredFiles].filter((f) => !actualFiles.has(f)).sort();
  for (const f of missing) {
    errors.push(`[漏报文件] src/${f} 声明了导出函数（${actuallyDeclaring.get(f).join(', ')}），但 exports.json 里没有`);
  }
  for (const f of extra) {
    // 该文件可能在 src 里但没有导出函数，也可能根本不存在（断言 1 已单独报过）
    const exists = existsSync(resolve(srcRoot, f));
    errors.push(
      exists
        ? `[多报文件] exports.json 列了 src/${f}，但该文件没有导出函数声明`
        : `[多报文件] exports.json 列了 src/${f}，但 src 下没有这个文件`,
    );
  }

  notes.push(`exports.json：${declaredFiles.size} 个文件 / ${fnTotal} 个函数`);
  notes.push(`src 下 .ts 文件 ${srcFiles.length} 个，其中声明了导出函数的 ${actualFiles.size} 个`);
  notes.push(`实际导出函数声明总数：${[...actuallyDeclaring.values()].reduce((s, l) => s + l.length, 0)}`);

  return { errors, notes };
}

/* -------------------------------------------------------------------- CLI */

function main(argv) {
  if (argv[0] === '-h' || argv[0] === '--help') {
    process.stdout.write('用法：node verify/check.mjs [exportsJson=verify/exports.json] [srcRoot=src]\n');
    return 0;
  }
  const { errors, notes } = check(argv);
  for (const note of notes) process.stdout.write(`· ${note}\n`);
  if (errors.length === 0) {
    process.stdout.write('✓ exports.json 与 src 一致（文件存在、函数相邻带 export、文件数吻合）\n');
    return 0;
  }
  process.stderr.write(`\n✗ ${errors.length} 项不一致：\n`);
  for (const e of errors) process.stderr.write(`  - ${e}\n`);
  return 1;
}

/** 只有直接执行才跑 CLI；被 import 时无副作用。 */
const entryPath = process.argv[1] ? toPosix(resolve(process.argv[1])) : '';
const selfPath = toPosix(fileURLToPath(import.meta.url));
if (entryPath === selfPath) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[check] 执行失败：${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
