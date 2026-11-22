/**
 * 搜索工具：glob 找文件、grep 找内容。
 *
 * 三条边界：只在工作区内走、只在读 scope 内走、都有上限。
 * 读 scope 是"防越权"也是"防 token 被无关文件吃掉"——同一个机制管两件事。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import { globToRegExp } from '../../../kernel/glob.ts';
import { resolveInsideWorkspace } from '../../../kernel/path.ts';
import type { FsScope } from '../../../kernel/scope.ts';
import { checkScope, UNRESTRICTED_SCOPE } from '../../../kernel/scope.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';

export { globToRegExp } from '../../../kernel/glob.ts';

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.harness', 'dist', 'build', 'out', '.cache', '__pycache__', '.venv', 'target']);
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_FILES = 20_000;

interface WalkedFile {
  abs: string;
  rel: string;
}

/**
 * @param displayRoot 返回路径的相对基准（永远是工作区根，而不是搜索起点），
 *                    否则同一个工具在不同参数下会给出两套路径，模型很容易找不到文件。
 */
function* walk(displayRoot: string, dir: string, depth: number, counter: { n: number }): Generator<WalkedFile> {
  if (depth > 24 || counter.n > MAX_WALK_FILES) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue; // 不跟符号链接，避免环
    const abs = join(dir, entry.name);
    const rel = relative(displayRoot, abs).split(sep).join('/');
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      yield* walk(displayRoot, abs, depth + 1, counter);
    } else if (entry.isFile()) {
      counter.n++;
      yield { abs, rel };
    }
  }
}

function looksBinary(buffer: Buffer): boolean {
  const limit = Math.min(buffer.length, 8000);
  for (let i = 0; i < limit; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

export interface SearchToolOptions {
  scope?: FsScope;
}

export function createSearchTools(options: SearchToolOptions = {}): {
  globTool: ToolDef<{ pattern: string; path?: string; limit?: number }>;
  grepTool: ToolDef<{ pattern: string; path?: string; glob?: string; ignore_case?: boolean; max_matches?: number }>;
} {
  const scope = options.scope ?? UNRESTRICTED_SCOPE;

  const globTool = defineTool<{ pattern: string; path?: string; limit?: number }>({
    name: 'glob',
    description:
      '按 glob 模式列出工作区内的文件（支持 **、*、?、{a,b}）。默认忽略 .git/node_modules/.harness 等目录，按修改时间从新到旧排序。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '例如 src/**/*.ts' },
        path: { type: 'string', description: '限定搜索目录（相对工作目录），默认整个工作区' },
        limit: { type: 'number', description: '最多返回多少个文件，默认 200' },
      },
      required: ['pattern'],
    },
    isConcurrencySafe: () => true,
    async run(args, ctx) {
      if (scope.read.length === 0) {
        throw new HarnessError('FS_SCOPE_DENIED', '当前 agent 没有读权限（scope.read 为空）');
      }
      const base = args.path ? resolveInsideWorkspace(ctx.cwd, args.path) : ctx.cwd;
      const regex = globToRegExp(args.pattern);
      const limit = Math.max(1, args.limit ?? 200);
      const counter = { n: 0 };
      const matched: Array<{ path: string; size: number; mtime: number }> = [];

      for (const file of walk(ctx.cwd, base, 0, counter)) {
        if (!checkScope(scope, file.rel, 'read').allowed) continue;
        if (!regex.test(file.rel)) continue;
        let stat;
        try {
          stat = statSync(file.abs);
        } catch {
          continue;
        }
        matched.push({ path: file.rel, size: stat.size, mtime: stat.mtimeMs });
      }

      matched.sort((a, b) => b.mtime - a.mtime);
      const kept = matched.slice(0, limit);
      return { files: kept, total: matched.length, truncated: matched.length > kept.length, scanned: counter.n };
    },
    render(_args, value) {
      const v = value as {
        files: Array<{ path: string; size: number }>;
        total: number;
        truncated: boolean;
        scanned: number;
      };
      if (v.files.length === 0) return `没有匹配的文件（扫描 ${v.scanned} 个文件）`;
      const lines = v.files.map((file) => `${file.path} (${file.size} B)`);
      const tail = v.truncated ? `\n…共 ${v.total} 个匹配，已截断` : '';
      return `${lines.join('\n')}${tail}`;
    },
  });

  const grepTool = defineTool<{
    pattern: string;
    path?: string;
    glob?: string;
    ignore_case?: boolean;
    max_matches?: number;
  }>({
    name: 'grep',
    description:
      '在工作区内按正则搜索文件内容，返回「文件:行号: 内容」。默认跳过二进制文件、大于 2MB 的文件和被忽略的目录。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript 正则表达式' },
        path: { type: 'string', description: '限定搜索目录（相对工作目录），默认整个工作区' },
        glob: { type: 'string', description: '只搜索匹配该 glob 的文件，例如 *.ts' },
        ignore_case: { type: 'boolean', description: '忽略大小写' },
        max_matches: { type: 'number', description: '最多返回多少条匹配，默认 100' },
      },
      required: ['pattern'],
    },
    isConcurrencySafe: () => true,
    async run(args, ctx) {
      if (scope.read.length === 0) {
        throw new HarnessError('FS_SCOPE_DENIED', '当前 agent 没有读权限（scope.read 为空）');
      }
      let regex: RegExp;
      try {
        regex = new RegExp(args.pattern, args.ignore_case ? 'i' : '');
      } catch (err) {
        throw new HarnessError('INVALID_REGEX', `正则无法编译：${err instanceof Error ? err.message : String(err)}`);
      }

      const base = args.path ? resolveInsideWorkspace(ctx.cwd, args.path) : ctx.cwd;
      const fileFilter = args.glob ? globToRegExp(args.glob) : null;
      const maxMatches = Math.max(1, args.max_matches ?? 100);
      const counter = { n: 0 };

      const matches: Array<{ file: string; line: number; text: string }> = [];
      let filesScanned = 0;
      let truncated = false;

      for (const file of walk(ctx.cwd, base, 0, counter)) {
        if (!checkScope(scope, file.rel, 'read').allowed) continue;
        if (fileFilter && !fileFilter.test(file.rel)) continue;
        let stat;
        try {
          stat = statSync(file.abs);
        } catch {
          continue;
        }
        if (stat.size > MAX_FILE_BYTES) continue;

        let buffer: Buffer;
        try {
          buffer = readFileSync(file.abs);
        } catch {
          continue;
        }
        if (looksBinary(buffer)) continue;
        filesScanned++;

        const lines = buffer.toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!regex.test(lines[i])) continue;
          matches.push({
            file: file.rel,
            line: i + 1,
            text: lines[i].length > 240 ? `${lines[i].slice(0, 240)}…` : lines[i],
          });
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
        }
        if (truncated) break;
      }

      return { matches, truncated, filesScanned };
    },
    render(_args, value) {
      const v = value as {
        matches: Array<{ file: string; line: number; text: string }>;
        truncated: boolean;
        filesScanned: number;
      };
      if (v.matches.length === 0) return `没有匹配（扫描 ${v.filesScanned} 个文件）`;
      const lines = v.matches.map((match) => `${match.file}:${match.line}: ${match.text.trim()}`);
      if (v.truncated) lines.push(`…匹配已截断（只显示前 ${v.matches.length} 条）`);
      return lines.join('\n');
    },
  });

  return { globTool, grepTool };
}

export const { globTool, grepTool } = createSearchTools();

