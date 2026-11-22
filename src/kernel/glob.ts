/**
 * glob 匹配（`**` / `*` / `?` / `{a,b}`）。
 *
 * 放在 core 是因为它同时服务于搜索工具和文件边界（scope），
 * 两处必须用**同一套**匹配语义，否则"grep 得到但 read 被拒"这种鬼故事就会出现。
 */

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function globToRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '{') {
      const end = pattern.indexOf('}', i);
      if (end > i + 1) {
        out += `(?:${pattern.slice(i + 1, end).split(',').map(escapeRe).join('|')})`;
        i = end;
      } else {
        out += '\\{';
      }
    } else {
      out += escapeRe(ch);
    }
  }
  return new RegExp(`${out}$`);
}

/** 统一成 POSIX 相对路径：去前导 ./、反斜杠转正斜杠 */
export function normalizeRelative(path: string): string {
  const posix = path.replace(/\\/g, '/');
  return posix.startsWith('./') ? posix.slice(2) : posix;
}

export function matchesAny(relativePath: string, globs: string[]): boolean {
  const normalized = normalizeRelative(relativePath);
  return globs.some((glob) => globToRegExp(glob).test(normalized));
}
