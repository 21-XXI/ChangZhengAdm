/**
 * 源码导出函数清单（静态分析：轻量词法 + 正则，不依赖 TypeScript 编译器）。
 *
 * 用途：给出"每个文件导出了哪些**函数**"，用于工具目录、文档生成、
 * 以及 profile 里的工具白名单自检。只认两种写法：
 *
 *   1. `export function name(...)` / `export async function name(...)`
 *   2. `export { a, b as c }`（不带 from，且被导出的本地名确实是函数）
 *
 * 刻意**不**统计：类、接口、类型、`export default`、`export * from`、
 * 带 `from` 的重新导出、名字对不上的箭头函数（那由调用方按需扩展）。
 * 判不准就不报——宁可少报，也不要误报。
 *
 * 做法：
 * - `maskNonCode` 把注释、字符串、模板文本、正则字面量替换成空格（保留换行，
 *   行号不漂），于是注释掉的 `export function foo` 不会被算进来，括号配平也
 *   不会被字符串里的 `)` 带偏。模板里的 `${...}` 只遮它内部的字面量：
 *   嵌套模板和条件表达式都不会把扫描带出模板之外。
 * - 签名允许跨行/带泛型：`extractExportedFunctions` 用括号栈找到函数体的 `{`。
 * - 结果按声明顺序；同一导出名只记一次。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { resolveInsideWorkspace } from '../../../kernel/path.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';

export interface ExportedFunction {
  /** 本地声明名（`b as c` 里是 `b`；`export function f` 里是 `f`） */
  name: string;
  /** 对外导出名（`b as c` 里是 `c`） */
  exportedAs: string;
  /** 1 起的行号（声明或 `export {}` 语句所在行） */
  line: number;
  /** 来源写法：`decl` = export function；`list` = export { ... } */
  kind: 'decl' | 'list';
  /** 仅 decl 有意义 */
  async?: boolean;
}

export interface FileExports {
  /** 相对扫描根的 POSIX 路径，例如 `core/ids.ts` */
  file: string;
  functions: ExportedFunction[];
}

export interface CollectOptions {
  /** 额外跳过的目录名（任意层级）；点目录永远跳过 */
  skipDirs?: string[];
  /** 文件扩展名，默认 ['.ts', '.tsx'] */
  extensions?: string[];
}

const DEFAULT_EXTENSIONS = ['.ts', '.tsx'];
const DEFAULT_SKIP = ['node_modules', '.git', 'dist', 'build', 'coverage'];
const IDENT = '[A-Za-z_$][\\w$]*';

/** 递归列出目录下的源码文件（绝对路径，按名字排序）。 */
export function listSourceFiles(root: string, options: CollectOptions = {}): string[] {
  const extensions = options.extensions ?? DEFAULT_EXTENSIONS;
  const skip = [...DEFAULT_SKIP, ...(options.skipDirs ?? [])];
  const out: string[] = [];

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return; // 读不了就当不存在，别让一个坏目录中断整轮扫描
    }
    for (const name of entries.sort()) {
      const full = join(dir, name);
      let isDir: boolean;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (!name.startsWith('.') && !skip.includes(name)) walk(full);
      } else if (extensions.includes(extname(name))) {
        out.push(full);
      }
    }
  };

  walk(root);
  return out;
}

/** `/` 前面出现这些字符时，该 `/` 视为正则字面量的起点；否则视为除号。 */
const REGEX_AFTER = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^', '\n']);

function prevMeaningfulChar(source: string, index: number): string {
  for (let i = index - 1; i >= 0; i--) {
    const c = source[i];
    if (!/\s/.test(c)) return c;
  }
  return '\n';
}

/**
 * 把非代码字符替换成空格（换行保留），产出与原文等长的字符串。
 *
 * 处理：`// ...`、`/* ... *\/`、'…'、"…"、`…`（含 `${}` 整段）、`/regex/flags`。
 * 定界符（引号/反引号）一并遮掉，保证掩码里不再出现这些字符。
 */
export function maskNonCode(source: string): string {
  const chars = [...source];
  const n = chars.length;

  const blank = (from: number, to: number): void => {
    for (let i = Math.max(0, from); i < to && i < n; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };

  /** 扫描到字符串/模板的结束位置（不含）；遇到换行视为未闭合，提前收手。 */
  const scanQuoted = (start: number, quote: string, allowNewline: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === quote) return j;
      if (!allowNewline && (c === '\n' || c === '\r')) return j;
      j++;
    }
    return n;
  };

  /** 从模板的 `${` 之后开始，找到与之配平的 `}`，返回该 `}` 的位置（不含）。 */
  const scanTemplateExpr = (start: number): number => {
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
        j = scanQuoted(j, c, false) + 1;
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

  /** 扫描模板字符串，返回结束反引号位置（不含）；遇到 `${` 会递归跳过表达式。 */
  function scanTemplate(start: number): number {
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
      const stop = scanQuoted(i, ch, false);
      // 连定界符一起遮：调用方拿到的掩码里不该再出现引号
      blank(i, stop + 1);
      i = stop + 1;
      continue;
    }

    if (ch === '`') {
      const stop = scanTemplate(i);
      // 模板文本与 `${}` 整段遮掉：我们只关心顶层 export 语句，
      // 模板里不可能藏着真正的导出声明。
      blank(i, stop + 1);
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

const CLOSE_OF: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/**
 * 从 `(` 开始配平，直到遇到**函数体**的 `{`（返回其位置）或 `;` / 文件尾（返回 -1）。
 *
 * 为什么不能只数圆括号：参数里的对象类型 `{ a: string }`、数组类型、泛型默认值
 * 都可能带 `)` / `]` 之外的括号，单靠圆括号计数会被 `<A = (x) => void>` 之类带偏。
 * 这里用统一的括号栈，栈空时看到的第一个 `{` 就是函数体起点。
 */
function findFunctionBody(src: string, start: number): number {
  const stack: string[] = [];
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '(' || c === '[' || c === '{') {
      if (c === '{' && stack.length === 0) return i;
      stack.push(CLOSE_OF[c] as string);
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      if (stack.length === 0) return -1; // 括号多余，畸形
      if (stack[stack.length - 1] === c) stack.pop();
      else return -1;
      continue;
    }
    if (c === ';' && stack.length === 0) return -1;
  }
  return -1;
}

function lineOf(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) if (source[i] === '\n') line++;
  return line;
}

/**
 * 文件里所有"值可能是函数"的本地名字：`function f`、`const f = function`、
 * `const f = (...) =>`、`const f = async () =>`。用于校验 `export { f }`。
 */
function functionLikeNames(masked: string): Set<string> {
  const names = new Set<string>();
  for (const m of masked.matchAll(new RegExp(`\\bfunction\\s*\\*?\\s*(${IDENT})`, 'g'))) {
    names.add(m[1] as string);
  }
  const assignedFn = new RegExp(
    `\\b(?:const|let|var)\\s+(${IDENT})\\s*(?::[^=;]+)?=\\s*(?:async\\s*)?(?:function\\b|\\(|<[^>]*>\\s*\\()`,
    'g',
  );
  for (const m of masked.matchAll(assignedFn)) names.add(m[1] as string);
  return names;
}

/** 提取单个文件的导出函数（按声明/语句顺序，导出名去重）。 */
export function extractExportedFunctions(source: string): ExportedFunction[] {
  const masked = maskNonCode(source);
  const fnNames = functionLikeNames(masked);
  type Hit = ExportedFunction & { at: number };
  const hits: Hit[] = [];

  // 1) export [async] function name(...)
  for (const m of masked.matchAll(new RegExp(`\\bexport\\s+(async\\s+)?function\\s*\\*?\\s*(${IDENT})`, 'g'))) {
    const at = m.index ?? 0;
    const name = m[2] as string;
    const open = masked.indexOf('(', at + m[0].length);
    if (open === -1 || findFunctionBody(masked, open) === -1) continue; // 畸形源码，跳过
    hits.push({ name, exportedAs: name, line: lineOf(masked, at), kind: 'decl', async: Boolean(m[1]), at });
  }

  // 2) export { a, b as c }
  for (const m of masked.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    const at = m.index ?? 0;
    // 后面必须跟语句结束：`export ... from` 是重新导出，`export {} =` 之类是畸形
    const after = masked.slice(at + m[0].length, at + m[0].length + 32);
    if (!/^\s*(?:;|$)/.test(after.replace(/\s+$/, ''))) continue;
    const line = lineOf(masked, at);
    for (const rawSpec of (m[1] ?? '').split(',')) {
      const spec = rawSpec.trim();
      if (!spec) continue;
      // 跳过 `type Foo` 这类纯类型说明符
      const match = spec.match(new RegExp(`^(${IDENT})(?:\\s+as\\s+(${IDENT}))?$`));
      if (!match) continue;
      const local = match[1] as string;
      const exportedAs = (match[2] ?? local) as string;
      if (!fnNames.has(local)) continue; // 本地不是函数（常量/类/类型/外部名），不报
      hits.push({ name: local, exportedAs, line, kind: 'list', at });
    }
  }

  hits.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const out: ExportedFunction[] = [];
  for (const hit of hits) {
    if (seen.has(hit.exportedAs)) continue;
    seen.add(hit.exportedAs);
    const { at: _at, ...rest } = hit;
    out.push(rest);
  }
  return out;
}

function toPosix(path: string): string {
  return path.split(sep).join('/');
}

/** 递归扫描 root 下所有 .ts/.tsx，返回每个文件的导出函数列表（按路径排序）。 */
export function collectExportedFunctions(root: string, options: CollectOptions = {}): FileExports[] {
  const files = listSourceFiles(root, options);
  const result: FileExports[] = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    result.push({ file: toPosix(relative(root, file)), functions: extractExportedFunctions(source) });
  }
  result.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return result;
}

/** 扁平视图：`{ 'core/ids.ts': ['newId', 'nowIso', ...] }`，方便打印与断言。 */
export function exportedFunctionMap(root: string, options: CollectOptions = {}): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  for (const entry of collectExportedFunctions(root, options)) {
    map[entry.file] = entry.functions.map((fn) => fn.exportedAs);
  }
  return map;
}

/** 模型侧工具：把扫描结果压缩成"文件 → 函数名"，避免一次塞进整份源码 */
export const exportsTool = defineTool<{ path?: string; limit?: number }>({
  name: 'exports',
  description:
    '列出工作区内每个源文件的导出函数（文件 → 函数名列表），用于快速建立项目地图。' +
    '比逐个 read 文件便宜得多，适合"先看清结构再动手"。',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对工作目录的目录，默认整个工作区' },
      limit: { type: 'number', description: '最多返回多少个文件，默认 60' },
    },
  },
  isConcurrencySafe: () => true,
  async run(args, ctx) {
    const root = args.path ? resolveInsideWorkspace(ctx.cwd, args.path) : ctx.cwd;
    const entries = collectExportedFunctions(root);
    const limit = Math.max(1, args.limit ?? 60);
    const kept = entries.slice(0, limit);
    return {
      root: relative(ctx.cwd, root).split(sep).join('/') || '.',
      files: kept.map((entry) => ({ file: entry.file, functions: entry.functions.map((fn) => fn.exportedAs) })),
      fileCount: entries.length,
      totalFunctions: entries.reduce((sum, entry) => sum + entry.functions.length, 0),
      truncated: entries.length > kept.length,
    };
  },
  render(_args, value) {
    const v = value as {
      root: string;
      files: Array<{ file: string; functions: string[] }>;
      fileCount: number;
      totalFunctions: number;
      truncated: boolean;
    };
    if (v.files.length === 0) return `没有找到导出函数（扫描根：${v.root}）`;
    const lines = v.files.map((entry) => `${entry.file}: ${entry.functions.join(', ')}`);
    const tail = v.truncated ? `\n…共 ${v.fileCount} 个文件，已截断` : '';
    return `${v.fileCount} 个文件 / ${v.totalFunctions} 个导出函数：\n${lines.join('\n')}${tail}`;
  },
});

/** CLI：`node src/tools/exports.ts [root]` 打印 JSON（默认 root = src）。 */
function main(argv: string[]): number {
  const root = argv[0] ?? 'src';
  const map = exportedFunctionMap(root);
  const total = Object.values(map).reduce((sum, names) => sum + names.length, 0);
  const payload = { root, totalFiles: Object.keys(map).length, totalFunctions: total, files: map };
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  return 0;
}

/**
 * 直接执行时才跑 CLI：被 `import` 时不能有任何副作用。
 * 用「自身路径以 exports.ts/js/mjs 结尾」判断，避免 -e / --test 等入口误命中。
 */
const entryPath = process.argv[1] ? toPosix(process.argv[1]) : '';
if (/\/exports\.(?:ts|tsx|js|mjs)$/.test(entryPath)) {
  process.exitCode = main(process.argv.slice(2));
}

