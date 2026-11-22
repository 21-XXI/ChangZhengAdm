/**
 * 权限模式：在审批 hooks 外面再包一层"能不能做"。
 *
 * - read-only：写工具与 shell 直接拒绝，不弹审批；
 * - workspace-write：按 profile 边界执行，需要批准的工具走原审批；
 * - danger-full-access：需要批准的工具自动放行（不再弹窗），profile 的读写边界仍然生效。
 *
 * 注意：这里只做运行期闸门，不改变 profile 的 scope；"完全访问"不等于越出工作区。
 */

import type { ToolHooks } from './tools/pipeline.ts';
import type { PermissionMode } from './settings.ts';

const WRITE_TOOLS = new Set(['write', 'edit', 'shell', 'pwsh', 'bash']);

export function createPermissionHooks(
  base: ToolHooks | undefined,
  getMode: () => PermissionMode,
): ToolHooks {
  return {
    async preExecute(call, tool) {
      const mode = getMode();

      if (mode === 'read-only') {
        if (WRITE_TOOLS.has(tool.name) || tool.requiresApproval) {
          return {
            kind: 'deny',
            reason: `当前权限是只读：${tool.name} 需要写入或执行，已拒绝。需要时在输入框下方切到“工作区可写”。`,
          };
        }
      }

      if (mode === 'danger-full-access' && tool.requiresApproval) {
        return { kind: 'allow' };
      }

      if (base?.preExecute) return base.preExecute(call, tool);
      return { kind: 'allow' };
    },
    ...(base?.postExecute ? { postExecute: base.postExecute } : {}),
  };
}
