/**
 * 文件工具：read / write / edit。
 *
 * read-only 模式在这里落实：光靠沙箱管住 shell 是不够的，
 * 文件工具自己能写，就必须同样被策略约束，否则"只读"是个假承诺。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import { resolveInsideWorkspace } from '../../../kernel/path.ts';
import type { FsScope } from '../../../kernel/scope.ts';
import { assertScope, UNRESTRICTED_SCOPE } from '../../../kernel/scope.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import { defineTool } from '../../../kernel/tools/registry.ts';

const MAX_READ_CHARS = 80_000;

export interface FileToolOptions {
  readOnly?: boolean;
  /** 每个 agent 的读写边界；缺省为不限制 */
  scope?: FsScope;
}

export function createFileTools(options: FileToolOptions = {}): {
  readTool: ToolDef<{ path: string; offset?: number; limit?: number }>;
  writeTool: ToolDef<{ path: string; content: string }>;
  editTool: ToolDef<{ path: string; old_string: string; new_string: string; replace_all?: boolean }>;
} {
  const readOnly = options.readOnly === true;
  const scope = options.scope ?? UNRESTRICTED_SCOPE;

  const readTool = defineTool<{ path: string; offset?: number; limit?: number }>({
    name: 'read',
    description: '读取工作区内一个文本文件的指定行区间，返回带行号的内容。默认从头读 2000 行。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的路径' },
        offset: { type: 'number', description: '起始行号（1 起）' },
        limit: { type: 'number', description: '最多读多少行，默认 2000' },
      },
      required: ['path'],
    },
    isConcurrencySafe: () => true,
    async run(args, ctx) {
      const target = resolveInsideWorkspace(ctx.cwd, args.path);
      assertScope(scope, relative(ctx.cwd, target), 'read');
      if (!existsSync(target)) throw new HarnessError('FILE_NOT_FOUND', `文件不存在：${args.path}`);
      const stat = statSync(target);
      if (stat.isDirectory()) throw new HarnessError('IS_DIRECTORY', `${args.path} 是目录`);

      const text = readFileSync(target, 'utf8');
      const allLines = text.split('\n');
      const totalLines = allLines.length;
      const offset = Math.max(1, args.offset ?? 1);
      const limit = Math.max(1, args.limit ?? 2000);
      const slice = allLines.slice(offset - 1, offset - 1 + limit);

      let budget = 0;
      const kept: string[] = [];
      for (const line of slice) {
        budget += line.length + 1;
        if (budget > MAX_READ_CHARS) break;
        kept.push(line);
      }

      return {
        path: args.path,
        startLine: offset,
        endLine: offset + kept.length - 1,
        totalLines,
        lines: kept,
        clipped: kept.length < slice.length,
      };
    },
    render(_args, value) {
      const v = value as {
        path: string;
        startLine: number;
        endLine: number;
        totalLines: number;
        lines: string[];
        clipped: boolean;
      };
      const width = String(v.endLine).length;
      const body = v.lines
        .map((line, i) => `${String(v.startLine + i).padStart(width, ' ')}| ${line}`)
        .join('\n');
      const header = `${v.path}（第 ${v.startLine}–${v.endLine} 行 / 共 ${v.totalLines} 行）`;
      return v.clipped ? `${header}\n${body}\n…（内容过长，已截断）` : `${header}\n${body}`;
    },
  });

  const writeTool = defineTool<{ path: string; content: string }>({
    name: 'write',
    description: '写入（覆盖）工作区内的一个文本文件，父目录不存在会自动创建。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的路径' },
        content: { type: 'string', description: '完整文件内容' },
      },
      required: ['path', 'content'],
    },
    isConcurrencySafe: () => false,
    async run(args, ctx) {
      if (readOnly) throw new HarnessError('SANDBOX_READ_ONLY', '当前处于 read-only 沙箱模式，禁止写文件');
      const target = resolveInsideWorkspace(ctx.cwd, args.path);
      assertScope(scope, relative(ctx.cwd, target), 'write');
      const existed = existsSync(target);
      if (existed && statSync(target).isDirectory()) {
        throw new HarnessError('IS_DIRECTORY', `${args.path} 是目录`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, args.content, 'utf8');
      return { path: args.path, bytes: Buffer.byteLength(args.content, 'utf8'), created: !existed };
    },
    render(_args, value) {
      const v = value as { path: string; bytes: number; created: boolean };
      return `${v.created ? '已创建' : '已覆盖'} ${v.path}（${v.bytes} 字节）`;
    },
  });

  const editTool = defineTool<{
    path: string;
    old_string: string;
    new_string: string;
    replace_all?: boolean;
  }>({
    name: 'edit',
    description:
      '对工作区内一个文件做精确字符串替换。old_string 必须在文件中唯一出现，否则请加长上下文或改用 replace_all。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作目录的路径' },
        old_string: { type: 'string', description: '要被替换的原文（含缩进）' },
        new_string: { type: 'string', description: '替换后的内容' },
        replace_all: { type: 'boolean', description: '为 true 时替换所有匹配' },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    isConcurrencySafe: () => false,
    async run(args, ctx) {
      if (readOnly) throw new HarnessError('SANDBOX_READ_ONLY', '当前处于 read-only 沙箱模式，禁止修改文件');
      const target = resolveInsideWorkspace(ctx.cwd, args.path);
      assertScope(scope, relative(ctx.cwd, target), 'write');
      if (!existsSync(target)) throw new HarnessError('FILE_NOT_FOUND', `文件不存在：${args.path}`);

      const original = readFileSync(target, 'utf8');
      const count = original.split(args.old_string).length - 1;
      if (count === 0) {
        throw new HarnessError('EDIT_NO_MATCH', `在 ${args.path} 里找不到待替换的原文`);
      }
      if (count > 1 && !args.replace_all) {
        throw new HarnessError('EDIT_AMBIGUOUS', `原文在 ${args.path} 里出现 ${count} 次，请加长上下文或使用 replace_all`);
      }

      const updated = args.replace_all
        ? original.split(args.old_string).join(args.new_string)
        : original.replace(args.old_string, args.new_string);
      writeFileSync(target, updated, 'utf8');

      return { path: args.path, replacements: args.replace_all ? count : 1 };
    },
    render(_args, value) {
      const v = value as { path: string; replacements: number };
      return `已修改 ${v.path}（${v.replacements} 处）`;
    },
  });

  return { readTool, writeTool, editTool };
}

