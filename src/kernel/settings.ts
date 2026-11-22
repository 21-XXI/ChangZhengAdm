/**
 * 会话级运行设置：权限模式与推理强度。
 *
 * 为什么落到事件里而不是 header：
 * - header 是创建时一次写死的，改它要重写文件，破坏"只追加"；
 * - 设置要能在会话中途切换，并且刷新/续跑后仍然生效；
 * - 事件天然可审计，`session/settings` 只影响运行参数，不投影进模型历史。
 */

import type { Session } from './session.ts';

/** 只读 / 工作区可写（危险操作询问） / 完全访问（自动允许危险操作） */
export type PermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type ReasoningEffort = 'low' | 'medium' | 'high';

export interface SessionSettings {
  permission: PermissionMode;
  /** 缺省 = 不显式传 reasoning_effort，交给模型默认 */
  reasoningEffort?: ReasoningEffort;
}

export const DEFAULT_SETTINGS: SessionSettings = { permission: 'workspace-write' };

export const PERMISSION_MODES: Array<{ id: PermissionMode; label: string; hint: string }> = [
  { id: 'read-only', label: '只读', hint: '禁止 write/edit 与 shell；只能读、搜、列' },
  { id: 'workspace-write', label: '工作区可写', hint: '写操作按角色边界执行；shell 需要批准' },
  { id: 'danger-full-access', label: '完全访问', hint: '危险操作不再逐次询问；请只在可信任务里用' },
];

export const REASONING_EFFORTS: Array<{ id: ReasoningEffort; label: string; hint: string }> = [
  { id: 'low', label: '低', hint: '更快、更省，适合明确的机械改动' },
  { id: 'medium', label: '中', hint: '默认的平衡档' },
  { id: 'high', label: '高', hint: '更长的思考，适合复杂设计与排错' },
];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access';
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return value === 'low' || value === 'medium' || value === 'high';
}

/** 从事件日志读最新设置；旧会话没有该事件时回到默认值。 */
export function readSessionSettings(session: Pick<Session, 'events'>): SessionSettings {
  let settings: SessionSettings = { ...DEFAULT_SETTINGS };
  for (const event of session.events) {
    if (event.type !== 'session/settings') continue;
    const data = event.data as Partial<SessionSettings> | undefined;
    if (data && isPermissionMode(data.permission)) settings.permission = data.permission;
    if (data && Object.prototype.hasOwnProperty.call(data, 'reasoningEffort')) {
      if (isReasoningEffort(data.reasoningEffort)) settings.reasoningEffort = data.reasoningEffort;
      else delete settings.reasoningEffort;
    }
  }
  return settings;
}
