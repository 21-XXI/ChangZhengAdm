/**
 * 工作区边界。所有文件工具、shell 的 cwd 都必须过这里。
 *
 * 检查两层：
 * 1. 词法层：resolve 后 relative 不得以 .. 开头（挡 ../ 和绝对路径）。
 * 2. 实际层：目标存在时 realpath 再比一次（挡符号链接逃逸）。
 */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { HarnessError } from './ids.ts';

export function resolveInsideWorkspace(root: string, input: string): string {
  const base = resolve(root);
  const target = resolve(base, input);

  const rel = relative(base, target);
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
    throw new HarnessError('PATH_OUTSIDE_WORKSPACE', `路径在工作区之外：${input}`, { target });
  }

  try {
    const real = realpathSync(target);
    const realRel = relative(realpathSync(base), real);
    if (realRel !== '' && (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel))) {
      throw new HarnessError('PATH_OUTSIDE_WORKSPACE', `路径经符号链接逃出工作区：${input}`, { target });
    }
  } catch (err) {
    if (err instanceof HarnessError) throw err;
    // 目标还不存在（write 新文件）——词法检查已经足够
  }

  return target;
}
