#!/usr/bin/env node
/**
 * 统计 test 目录下各测试文件中 assert 形式的调用次数。
 *
 * 用法（在工作目录下）：
 *   node src/count-assertions.mjs                        # 默认递归扫描 ./test，输出 JSON
 *   node src/count-assertions.mjs <dir>                  # 扫描指定目录（相对工作目录）
 *   node src/count-assertions.mjs --format table         # 输出可读表格
 *   node src/count-assertions.mjs <dir> --format=table   # 目录与选项顺序任意
 *
 * 输出：
 *   默认（--format json）：[{ file, count }] 的 JSON 数组写到 stdout
 *   --format table      ：表头 "FILE  COUNT"，每行一个文件，末尾一行 "TOTAL"
 *   file 一律相对工作目录，用 / 分隔。
 * 顺序：count 降序，同数按 file 字典序（码点序）升序。
 *
 * 计入的形式（assert 必须是独立标识符，前面不能是 `.` 或标识符字符）：
 *   assert(...)
 *   assert.strictEqual(...) / assert.deepEqual(...) / await assert.rejects(...)
 *   assert . equal (...)（点号两侧允许空白与换行）
 * 不计入：
 *   - 注释（// 与块注释）
 *   - 字符串、模板字符串（含 ${...} 内的代码，保守处理）
 *   - 正则字面量内部的文本
 *   - 成员访问/属性名：obj.assert(、foo.assert.equal(、defs['assert.equal(' ……
 *     （字符串里那种会被上面第 2 条抹掉）
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = process.cwd();
const DEFAULT_DIR = 'test';
// 测试文件：*.test.* / *.spec.* 优先；目录里其他 .js/.ts 文件也算
const TEST_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);

/** 递归收集目录下的文件（绝对路径），按名字排序保证输出稳定。 */
function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

const KEYWORD_BEFORE_REGEX = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
]);

/**
 * 小状态机：把注释、字符串、模板字符串、正则字面量的内容替换成空格，
 * 保留换行与长度，从而不破坏后续正则的匹配位置判断。
 * 这是「简单启发式」，不是完整 JS 词法分析。
 */
function maskNonCode(source) {
  const n = source.length;
  const out = source.split('');
  const blank = (i) => {
    if (i < n && out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
  };

  let i = 0;
  // 上一个有意义的 token：{ kind: 'punct'|'word'|'value', text }
  let prev = null;

  const regexAllowed = () => {
    if (prev === null) return true;
    if (prev.kind === 'word') return KEYWORD_BEFORE_REGEX.has(prev.text);
    if (prev.kind === 'value') return false; // 值后面是除号
    // 标点：`)` `]` `}` 后是除号，其余（`=` `(` `,` `:` 等）后是正则
    return !(prev.text === ')' || prev.text === ']');
  };

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // 行注释
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        blank(i);
        i++;
      }
      continue;
    }

    // 块注释
    if (ch === '/' && next === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        blank(i);
        i++;
      }
      blank(i);
      blank(i + 1);
      i += 2;
      continue;
    }

    // 单/双引号字符串
    if (ch === '"' || ch === "'") {
      const quote = ch;
      blank(i);
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          blank(i);
          i++;
          break;
        }
        if (source[i] === '\n') break; // 未闭合，别吞掉后面的代码
        blank(i);
        i++;
      }
      prev = { kind: 'value', text: 'str' };
      continue;
    }

    // 模板字符串：整段按字符串处理（含 ${...} 里的代码）
    if (ch === '`') {
      blank(i);
      i++;
      while (i < n) {
        if (source[i] === '\\') {
          blank(i);
          blank(i + 1);
          i += 2;
          continue;
        }
        if (source[i] === '`') {
          blank(i);
          i++;
          break;
        }
        blank(i);
        i++;
      }
      prev = { kind: 'value', text: 'tpl' };
      continue;
    }

    // 正则字面量
    if (ch === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n) {
        const c = source[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        for (let k = i; k <= j; k++) blank(k);
        i = j + 1;
        while (i < n && /[a-z]/i.test(source[i])) {
          blank(i);
          i++;
        }
        prev = { kind: 'value', text: 're' };
        continue;
      }
      // 不是正则（比如没闭合），当普通字符处理
      prev = { kind: 'punct', text: '/' };
      i++;
      continue;
    }

    // 标识符 / 关键字
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_$]/.test(source[j])) j++;
      prev = { kind: 'word', text: source.slice(i, j) };
      i = j;
      continue;
    }

    // 数字
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < n && /[0-9a-zA-Z_.]/.test(source[j])) j++;
      prev = { kind: 'value', text: 'num' };
      i = j;
      continue;
    }

    if (!/\s/.test(ch)) {
      prev = { kind: 'punct', text: ch };
    }
    i++;
  }

  return out.join('');
}

// assert 调用：
//   - assert 前不能是标识符字符或 `.`（排除 obj.assert / foo.assert.equal）
//   - assert 后允许 `.name` 链（含空白、换行），最后必须是 `(`
const ASSERT_CALL_RE = /(?<![\w$.])assert(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(/g;

function countAssertions(source) {
  const masked = maskNonCode(source);
  const matches = masked.match(ASSERT_CALL_RE);
  return matches ? matches.length : 0;
}

/** 解析 argv：区分位置参数（目录）与 --format/--format= 选项。未知选项直接报错。 */
function parseArgs(argv) {
  let dir = null;
  let format = 'json';
  let formatSeen = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true, dir, format };
    }
    if (arg === '--format' || arg.startsWith('--format=')) {
      if (formatSeen) throw new Error('--format 只能指定一次');
      formatSeen = true;
      if (arg === '--format') {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('-')) {
          throw new Error('--format 需要一个值：json 或 table');
        }
        format = value;
        i++;
      } else {
        format = arg.slice('--format='.length);
      }
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`未知选项：${arg}`);
    }
    if (dir !== null) throw new Error(`只支持一个目录参数，多出：${arg}`);
    dir = arg;
  }

  if (format !== 'json' && format !== 'table') {
    throw new Error(`不支持的格式：${format}（可选 json / table）`);
  }
  return { help: false, dir, format };
}

const USAGE = [
  '用法: node src/count-assertions.mjs [dir] [--format json|table]',
  '  dir             要扫描的目录（相对工作目录），默认 test',
  '  --format json   输出 [{ file, count }] JSON 数组（默认）',
  '  --format table  输出可读表格：文件路径 + 断言数，末尾 TOTAL 行',
  '排序：count 降序，同数按文件路径字典序。',
  '',
].join('\n');

/** count 降序，同数按路径字典序（码点序，与 locale 无关）。 */
function sortResults(results) {
  return [...results].sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
  });
}

/** 表格：路径列左对齐、count 列右对齐，末尾 TOTAL 汇总。 */
function renderTable(results) {
  const header = ['FILE', 'COUNT'];
  const rows = results.map((r) => [r.file, String(r.count)]);
  const total = results.reduce((sum, r) => sum + r.count, 0);
  // TOTAL 行只画一条分隔线，不重复表头
  const all = [header, ...rows];
  const width = Math.max(...all.map((row) => row[0].length));

  const line = (row) => `${row[0].padEnd(width)}  ${row[1].padStart(5)}`;
  const out = [line(header), `${'-'.repeat(width)}  ${'-'.repeat(5)}`];
  for (const row of rows) out.push(line(row));
  out.push(`${'-'.repeat(width)}  ${'-'.repeat(5)}`);
  out.push(line(['TOTAL', String(total)]));
  return `${out.join('\n')}\n`;
}

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }

  const targetArg = parsed.dir ?? DEFAULT_DIR;
  const targetDir = resolve(ROOT, targetArg);

  let isDir = false;
  try {
    isDir = statSync(targetDir).isDirectory();
  } catch {
    process.stderr.write(`目录不存在：${targetArg}\n`);
    process.exit(1);
  }
  if (!isDir) {
    process.stderr.write(`不是目录：${targetArg}\n`);
    process.exit(1);
  }

  const results = [];
  for (const abs of walk(targetDir)) {
    if (!TEST_FILE_RE.test(abs)) continue;
    let source;
    try {
      source = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    // 空文件（例如残留的占位脚本）没有断言可数，也没有统计意义，直接跳过，
    // 否则会在结果里凭空多出一条 count: 0 的记录。
    if (source.trim() === '') continue;
    results.push({
      file: relative(ROOT, abs).split(sep).join('/'),
      count: countAssertions(source),
    });
  }

  const sorted = sortResults(results);

  if (parsed.format === 'table') {
    process.stdout.write(renderTable(sorted));
  } else {
    process.stdout.write(`${JSON.stringify(sorted, null, 2)}\n`);
  }
}

main();
