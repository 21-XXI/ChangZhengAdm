/**
 * 独立扫描脚本：递归遍历 src/**\/*.ts，找出**导出的函数名**，输出按文件分组的 JSON
 * `{ "相对/POSIX/路径.ts": ["fnName", ...] }`（按文件名、函数名字典序）。
 *
 * 识别范围（只有带 export 关键字的才算）：
 *   1. `export function name(...)` / `export async function name(...)`（含 `function*`）
 *   2. `export const name = (...) => ...` / `export let name: T = async x => ...`
 *   3. `export { name }` / `export { local as name }`（不带 from，且本地名确实是函数）
 *
 * 不统计：类、接口、类型、`export default`、带 `from` 的再导出、
 * `export const x = 1`（值不是函数）、非导出的本地函数。
 *
 * 两条路径：
 *   - 能 `import('typescript')` → 用 TypeScript 编译器 API 遍历 AST（权威）。
 *   - 否则（本仓库现状：无 node_modules、无 typescript 依赖）→ 纯正则 + 轻量词法：
 *     先把注释/字符串/模板/正则字面量遮成空格（保留换行，行号不漂），再匹配，
 *     并用括号配平确认是真正的函数定义。
 *
 * 用法：
 *   node test/scan-exports.mjs [srcRoot] [--out verify/exports.json] [--stdout] [-v]
 *
 * 位置说明：本会话的写入范围只允许 src/**、test/**、package.json、tsconfig.json，
 * 因此脚本落在 test/scan-exports.mjs；**默认输出路径仍是 verify/exports.json**
 * （运行时写入，不受该策略限制）。要放到 verify/ 下执行：
 *   （复制文件）cp test/scan-exports.mjs verify/scan-exports.mjs && node verify/scan-exports.mjs
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.harness']);
const IDENT = '[A-Za-z_$][\\w$]*';

/* ------------------------------------------------------------------ CLI */

function parseArgs(argv) {
  const opts = { root: 'src', out: 'verify/exports.json', stdout: false, verbose: false, help: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i] ?? opts.out;
    else if (a === '--stdout') opts.stdout = true;
    else if (a === '-v' || a === '--verbose') opts.verbose = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else rest.push(a);
  }
  if (rest.length > 0) opts.root = rest[0];
  return opts;
}

/* ------------------------------------------------ 文件遍历（不依赖 ts） */

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc; // 读不了就当不存在，别让一个坏目录中断整轮扫描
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
    // 只要 .ts（本任务口径）；.d.ts 是类型声明，排除
    if (extname(name) !== '.ts' || name.endsWith('.d.ts')) continue;
    acc.push(full);
  }
  return acc;
}

const toPosix = (p) => p.split(sep).join('/');

/* -------------------------------------- TypeScript 编译器 API（有就用） */

/** 能解析到 typescript 就返回它，否则 null。 */
function loadTypeScript() {
  try {
    const require = createRequire(join(process.cwd(), 'test', 'scan-exports.mjs'));
    return require('typescript');
  } catch {
    return null;
  }
}

const hasExportModifier = (ts, node) =>
  Boolean((ts.getModifiers?.(node) ?? node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword));

const isFunctionValue = (ts, node) =>
  Boolean(node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node)));

function scanWithTypeScript(ts, files, root) {
  const result = {};
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const names = [];

    // 先收集本地函数名（供 `export { f }` 校验）
    const localFunctionNames = new Set();
    const collectLocals = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name) localFunctionNames.add(node.name.text);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && isFunctionValue(ts, node.initializer)) {
        localFunctionNames.add(node.name.text);
      }
      ts.forEachChild(node, collectLocals);
    };
    collectLocals(sf);

    const visit = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && hasExportModifier(ts, node)) {
        names.push(node.name.text);
      } else if (ts.isVariableStatement(node) && hasExportModifier(ts, node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && isFunctionValue(ts, decl.initializer)) names.push(decl.name.text);
        }
      } else if (ts.isExportDeclaration(node) && !node.moduleSpecifier && node.isTypeOnly !== true) {
        for (const el of node.exportClause?.elements ?? []) {
          if (el.isTypeOnly) continue;
          if (localFunctionNames.has((el.propertyName ?? el.name).text)) names.push(el.name.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    const uniq = [...new Set(names)];
    if (uniq.length > 0) result[toPosix(relative(root, file))] = uniq;
  }
  return result;
}

/* ------------------------------------------------ 纯正则 / 轻量词法回退 */

/** `/` 之前出现这些字符时，该 `/` 视为正则字面量起点，而非除号。 */
const REGEX_AFTER = new Set('(,=:[!&|?{};+-*%<>~^\n'.split(''));

function prevMeaningfulChar(source, index) {
  for (let i = index - 1; i >= 0; i--) {
    if (!/\s/.test(source[i])) return source[i];
  }
  return '\n';
}

/**
 * 把注释、字符串、模板（含 `${}`）、正则字面量替换成空格，保留换行。
 * 于是注释掉的 `export function foo` 不算数，字符串里的 `)` 也不会带偏配平。
 */
function maskNonCode(source) {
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

const CLOSE_OF = { '(': ')', '[': ']', '{': '}' };
const OPEN_OF = { ')': '(', ']': '[', '}': '{' };

/**
 * 从 `start` 开始配平括号，返回最外层括号配平**之后**的位置；
 * 栈空时遇到 `;` 或文件尾视为未配平，返回 -1。用于确认"这里是完整表达式"。
 */
function matchBalanced(src, start) {
  const stack = [];
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (OPEN_OF[c]) {
      stack.push(c);
      continue;
    }
    if (CLOSE_OF[c]) {
      if (!stack.length) return -1;
      if (OPEN_OF[c] !== stack.pop()) return -1;
      if (!stack.length) return i + 1;
      continue;
    }
    if (c === ';' && !stack.length) return -1;
  }
  return -1;
}

/**
 * 从 `=` 之后起，判断初始化表达式是否是箭头函数/函数表达式（并配平到表达式末尾）。
 * `const x = (a + b)`、`const x = {}` 之类返回 false。
 */
function isArrowOrFunctionValue(src, from) {
  let i = from;
  while (i < src.length && /\s/.test(src[i])) i++;
  const rest = src.slice(i);
  if (/^(?:async\s*)?function\b/.test(rest)) {
    const open = src.indexOf('(', i);
    return open !== -1 && matchBalanced(src, open) !== -1;
  }
  if (new RegExp(`^(?:async\\s+)?${IDENT}\\s*=>`).test(rest)) return true; // 单参无括号
  if (/^(?:async\s*)?(?:<[^>]*>\s*)?\(/.test(rest)) {
    const open = src.indexOf('(', i);
    if (open === -1) return false;
    const end = matchBalanced(src, open);
    if (end === -1) return false; // 括号或类型没闭合
    let k = end;
    while (k < src.length && /\s/.test(src[k])) k++;
    if (src.startsWith('=>', k)) return true;
    // `(a): T =>` 这类带返回类型的箭头：跳过 `: T` 后必须紧跟 `=>`
    if (src[k] === ':') {
      let d = k + 1;
      let depth = 0;
      while (d < src.length) {
        const c = src[d];
        if (c === '(' || c === '[' || c === '{' || c === '<') depth++;
        else if (c === ')' || c === ']' || c === '}' || c === '>') depth--;
        else if (depth === 0 && src.startsWith('=>', d)) return true;
        else if (depth === 0 && (c === ';' || c === '\n')) return false;
        else if (depth < 0) return false;
        d++;
      }
      return false;
    }
    return false;
  }
  return false;
}

function scanWithRegex(files, root) {
  const result = {};
  for (const file of files) {
    const masked = maskNonCode(readFileSync(file, 'utf8'));
    const names = [];

    // 1) export [async] function [*] name(...)
    for (const m of masked.matchAll(new RegExp(`\\bexport\\s+(async\\s+)?function\\s*\\*?\\s*(${IDENT})`, 'g'))) {
      const at = m.index ?? 0;
      const open = masked.indexOf('(', at + m[0].length);
      if (open === -1) continue;
      if (matchBalanced(masked, open) === -1) continue; // 畸形源码，跳过
      names.push(m[2]);
    }

    // 2) export const/let name[: T] = 箭头函数 / 函数表达式
    for (const m of masked.matchAll(new RegExp(`\\bexport\\s+(?:const|let)\\s+(${IDENT})\\s*(?::[^=;]+)?=`, 'g'))) {
      const at = (m.index ?? 0) + m[0].length;
      if (isArrowOrFunctionValue(masked, at)) names.push(m[1]);
    }

    // 3) export { a, b as c }（不带 from；本地名必须是函数）
    const localFns = new Set();
    for (const m of masked.matchAll(new RegExp(`\\bfunction\\s*\\*?\\s*(${IDENT})`, 'g'))) localFns.add(m[1]);
    for (const m of masked.matchAll(new RegExp(`\\b(?:const|let)\\s+(${IDENT})\\s*(?::[^=;]+)?=`, 'g'))) {
      if (isArrowOrFunctionValue(masked, (m.index ?? 0) + m[0].length)) localFns.add(m[1]);
    }
    for (const m of masked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
      const at = m.index ?? 0;
      const after = masked.slice(at + m[0].length, at + m[0].length + 32);
      if (!/^\s*(?:;|$)/.test(after.replace(/\s+$/, ''))) continue; // 带 from 的再导出 / 畸形
      for (const raw of (m[1] ?? '').split(',')) {
        const spec = raw.trim();
        if (!spec) continue;
        const hit = spec.match(new RegExp(`^(${IDENT})(?:\\s+as\\s+(${IDENT}))?$`));
        if (!hit) continue; // `type Foo` 之类
        if (!localFns.has(hit[1])) continue;
        names.push(hit[2] ?? hit[1]);
      }
    }

    const uniq = [...new Set(names)];
    if (uniq.length > 0) result[toPosix(relative(root, file))] = uniq;
  }
  return result;
}

/* ---------------------------------------------------------------- 主流程 */

/** 文件名字典序，函数名字典序。 */
function sortResult(map) {
  const out = {};
  for (const file of Object.keys(map).sort()) {
    out[file] = [...new Set(map[file])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    process.stdout.write('用法：node test/scan-exports.mjs [srcRoot] [--out verify/exports.json] [--stdout] [-v]\n');
    return 0;
  }

  const root = resolve(opts.root);
  if (!existsSync(root)) throw new Error(`扫描根不存在：${opts.root}`);

  const files = walk(root, []);
  const ts = loadTypeScript();
  const mode = ts ? `typescript@${ts.version}` : 'regex-fallback';
  if (opts.verbose) process.stderr.write(`[scan-exports] mode=${mode} files=${files.length} root=${opts.root}\n`);

  const map = sortResult(ts ? scanWithTypeScript(ts, files, root) : scanWithRegex(files, root));
  const json = `${JSON.stringify(map, null, 2)}\n`;

  if (opts.stdout) {
    process.stdout.write(json);
  } else {
    const outPath = resolve(opts.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, json, 'utf8');
    if (opts.verbose) {
      const total = Object.values(map).reduce((sum, list) => sum + list.length, 0);
      process.stderr.write(`[scan-exports] ${Object.keys(map).length} 文件 / ${total} 函数 → ${opts.out}\n`);
    }
  }
  return 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`[scan-exports] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
}
