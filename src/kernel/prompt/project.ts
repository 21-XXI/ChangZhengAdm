/**
 * 项目约定：把工作区里的 AGENTS.md / .harness/instructions.md 读成一段稳定提示词。
 *
 * 纪律：
 * - 只在会话创建时读一次，内容进系统提示词前缀（不每轮重读，避免破坏前缀缓存）；
 * - 有大小上限，超出截断并显式标注；
 * - 路径固定在约定的文件上，不接受调用方传任意路径（避免变成文件读取后门）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export interface ProjectInstructionsOptions {
  /** 覆盖默认文件清单（相对工作区） */
  files?: string[];
  /** 内容上限，按字符计；默认 16000 */
  maxBytes?: number;
}

export const DEFAULT_INSTRUCTION_FILES = ['AGENTS.md', '.harness/instructions.md', '.harness/AGENTS.md'];

export function readProjectInstructions(cwd: string, options: ProjectInstructionsOptions = {}): string | null {
  const files = options.files ?? DEFAULT_INSTRUCTION_FILES;
  const maxBytes = Math.max(256, options.maxBytes ?? 16_000);
  const parts: string[] = [];
  let used = 0;

  for (const name of files) {
    const target = resolve(cwd, name);
    const rel = relative(cwd, target);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    if (!existsSync(target)) continue;
    let text: string;
    try {
      text = readFileSync(target, 'utf8').replace(/\r\n/g, '\n').trim();
    } catch {
      continue;
    }
    if (!text) continue;
    const remaining = maxBytes - used;
    if (remaining <= 0) break;
    const body = text.length > remaining ? `${text.slice(0, remaining)}\n…（已截断）` : text;
    used += body.length;
    parts.push(`### ${rel.split(/[\\/]/).join('/')}\n${body}`);
  }

  if (parts.length === 0) return null;
  return ['## 项目约定（来自工作区；与任务冲突时以用户当前指令为准）', ...parts].join('\n\n');
}
