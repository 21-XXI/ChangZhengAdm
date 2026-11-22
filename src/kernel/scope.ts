/**
 * 文件边界（FsScope）：每个 agent 能读什么、能写什么。
 *
 * 这是"串行 + 严格边界"那条决定的落地点。三条规则：
 * 1. `deny` 优先级最高 —— 先拒后放，避免在 allow 里写例外。
 * 2. 读也要管 —— 读边界既防越权，也防 token 被无关文件吃掉。
 * 3. 空数组 = 什么都不允许（fail closed），不是"不限制"。
 */

import { HarnessError } from './ids.ts';
import { matchesAny, normalizeRelative } from './glob.ts';

export interface FsScope {
  /** 允许读的 glob；空数组 = 不可读 */
  read: string[];
  /** 允许写的 glob；空数组 = 只读 */
  write: string[];
  /** 最高优先级，命中即拒（例如 **\/.env、**\/secrets/**） */
  deny?: string[];
}

export type AccessKind = 'read' | 'write';

export interface ScopeDecision {
  allowed: boolean;
  reason?: string;
}

export const UNRESTRICTED_SCOPE: FsScope = { read: ['**'], write: ['**'] };

export function checkScope(scope: FsScope, relativePath: string, kind: AccessKind): ScopeDecision {
  const rel = normalizeRelative(relativePath);

  if (scope.deny && matchesAny(rel, scope.deny)) {
    return { allowed: false, reason: `命中 deny 规则：${rel}` };
  }

  const allow = kind === 'read' ? scope.read : scope.write;
  if (!allow || allow.length === 0) {
    return { allowed: false, reason: `当前 agent 对${kind === 'read' ? '读' : '写'}没有授权：${rel}` };
  }
  if (!matchesAny(rel, allow)) {
    return { allowed: false, reason: `${rel} 不在${kind === 'read' ? '读' : '写'}范围内（允许：${allow.join(', ')}）` };
  }
  return { allowed: true };
}

export function assertScope(scope: FsScope, relativePath: string, kind: AccessKind): void {
  const decision = checkScope(scope, relativePath, kind);
  if (!decision.allowed) {
    throw new HarnessError('FS_SCOPE_DENIED', decision.reason ?? `越界访问：${relativePath}`, { path: relativePath, kind });
  }
}

/** 给搜索工具用：只保留可读的候选文件 */
export function filterReadable(scope: FsScope, paths: string[]): string[] {
  return paths.filter((path) => checkScope(scope, path, 'read').allowed);
}
