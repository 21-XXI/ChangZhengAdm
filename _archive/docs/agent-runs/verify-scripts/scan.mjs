// 递归扫描 src/**/*.ts，收集 `export [async] function name` 的导出名。
// 输出 { <相对 src 的 POSIX 路径>: [name...] }，仅保留有命中的文件。
// 结果写入 verify/scan-result.json，并打印到 stdout。
import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE); // 工作目录根（verify/ 的上一级）
const SRC = join(ROOT, 'src');
const OUT = join(HERE, 'scan-result.json');

const PATTERN = /export\s+(async\s+)?function\s+([A-Za-z0-9_$]+)/g;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);

/** 递归列出 src 下所有 .ts 文件（绝对路径，按名字排序）。 */
function listTs(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return out; // 目录读不了就当不存在
  }
  for (const name of entries.sort()) {
    const full = join(dir, name);
    let isDir;
    try {
      isDir = statSync(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) {
      if (!name.startsWith('.') && !SKIP_DIRS.has(name)) out.push(...listTs(full));
    } else if (name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const result = {};
for (const file of listTs(SRC)) {
  const source = readFileSync(file, 'utf8');
  const names = [];
  for (const m of source.matchAll(PATTERN)) names.push(m[2]);
  if (names.length === 0) continue;
  result[relative(SRC, file).split(sep).join('/')] = names;
}

const json = JSON.stringify(result, null, 2);
mkdirSync(HERE, { recursive: true });
writeFileSync(OUT, json + '\n', 'utf8');
process.stdout.write(json + '\n');
