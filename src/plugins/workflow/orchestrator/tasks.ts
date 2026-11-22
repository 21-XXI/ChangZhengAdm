/**
 * 会话级任务记录：长程任务里"这个对话的任务图"落在 `.harness/tasks/<会话 id>.json`。
 *
 * 为什么按会话存：任务图是对话的产物，不是全局文件。同一个工作区可以同时有多个
 * 长程对话，各自的任务/角色配置不能互相覆盖；运行记录仍然复用 RunStore。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { Run, TaskGraph } from './types.ts';

export interface TaskRecord {
  sessionId: string;
  path: string;
  graph: TaskGraph;
  createdAt: string;
  updatedAt: string;
  runId?: string;
  status?: Run['status'] | 'planned';
}

export function tasksDir(workspace: string): string {
  return join(workspace, '.harness', 'tasks');
}

export function taskFile(workspace: string, sessionId: string): string {
  return join(tasksDir(workspace), `${sessionId}.json`);
}

/** UI/工具里用的相对路径（POSIX 分隔符），便于写进事件和返回给模型。 */
export function taskRelativePath(sessionId: string): string {
  return `.harness/tasks/${sessionId}.json`;
}

export function saveTask(workspace: string, record: Omit<TaskRecord, 'path' | 'createdAt' | 'updatedAt'> & { createdAt?: string }): TaskRecord {
  const dir = tasksDir(workspace);
  mkdirSync(dir, { recursive: true });
  const file = taskFile(workspace, record.sessionId);
  const now = new Date().toISOString();
  const saved: TaskRecord = {
    sessionId: record.sessionId,
    path: taskRelativePath(record.sessionId),
    graph: record.graph,
    createdAt: record.createdAt ?? now,
    updatedAt: now,
    runId: record.runId,
    status: record.status,
  };
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(saved, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
  return saved;
}

export function loadTask(workspace: string, sessionId: string): TaskRecord | null {
  const file = taskFile(workspace, sessionId);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as TaskRecord;
    if (!parsed || !parsed.graph || !Array.isArray(parsed.graph.nodes)) return null;
    return { ...parsed, sessionId, path: taskRelativePath(sessionId) };
  } catch {
    return null;
  }
}

export function updateTask(
  workspace: string,
  sessionId: string,
  patch: Partial<Pick<TaskRecord, 'graph' | 'runId' | 'status'>>,
): TaskRecord | null {
  const current = loadTask(workspace, sessionId);
  if (!current) return null;
  return saveTask(workspace, {
    sessionId,
    graph: patch.graph ?? current.graph,
    createdAt: current.createdAt,
    runId: patch.runId ?? current.runId,
    status: patch.status ?? current.status,
  });
}
