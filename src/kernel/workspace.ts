/**
 * 工作区：用户目录的持久记录（照 DSH 的 Workspace 做）。
 *
 * 为什么不能"就用 cwd"：cwd 是进程属性，会随启动方式漂移（快捷方式、桌面壳、
 * 计划任务、CI）。工作区是**规范路径 + 稳定 id + 可读标题**的记录：
 *
 * - `path`：`realpath` 之后的规范路径；文件工具、shell、沙箱根、会话 cwd 全钉在它上面。
 * - `id`：第一次打开时生成，之后随目录一起搬走也不变（记录就在目录里）。
 * - `title`：默认取目录最后一段，给侧栏/顶栏一个可读名字。
 *
 * 与 DSH 的差异（写在这里，避免以后误以为漏了）：
 * - DSH 把注册表放在用户 profile 的存储里，这里放在 `<工作区>/.harness/workspace.json`：
 *   这个 harness 没有跨工作区的全局注册表，会话与账本本来就按工作区落盘。
 * - 目录必须**已经存在**才认（和 `WorkspaceRegistry.create` 一样拒绝猜路径）；
 *   要新建的工作区由调用方（桌面端/用户）先建目录。
 * - 记录写不进去（只读工作区）时返回 `persisted: false`，不阻断以只读方式跑；
 *   id 由路径派生，保证同一目录每次得到同一个 id。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, parse, relative, resolve } from 'node:path';
import type { SessionMeta } from './events.ts';
import { HarnessError, nowIso } from './ids.ts';

export const WORKSPACE_FORMAT_VERSION = 1;
export const WORKSPACE_FILE = 'workspace.json';

export interface Workspace {
  version: number;
  /** 稳定记录 id（生成后不再改） */
  id: string;
  /** 规范路径（realpath） */
  path: string;
  /** 显示标题，默认目录最后一段 */
  title: string;
  createdAt: string;
  updatedAt: string;
  /** 这次是不是真的把记录写进了磁盘（只读工作区为 false） */
  persisted: boolean;
}

interface WorkspaceFile {
  version?: number;
  id?: unknown;
  path?: unknown;
  title?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
}

/** 目录必须存在且是目录；返回 realpath 之后的规范路径。 */
export function canonicalWorkspacePath(input: string): string {
  const absolute = resolve(input);
  if (!existsSync(absolute)) {
    throw new HarnessError('WORKSPACE_NOT_FOUND', `工作区目录不存在：${input}`);
  }
  if (!statSync(absolute).isDirectory()) {
    throw new HarnessError('WORKSPACE_NOT_DIRECTORY', `工作区不是目录：${input}`);
  }
  return realpathSync.native ? realpathSync.native(absolute) : realpathSync(absolute);
}

/** 默认可读标题：目录最后一段；根目录用它自己的写法（C:\、/）。 */
export function defaultWorkspaceTitle(path: string): string {
  const name = basename(path);
  return name || parse(path).root;
}

/** 路径派生 id：记录写不进去时仍保证同一目录得到同一个 id。 */
export function derivedWorkspaceId(path: string): string {
  // Windows 路径大小写不敏感；POSIX 上必须区分，否则 /a 与 /A 会被当成同一个工作区
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  return `ws_${createHash('sha1').update(key).digest('hex').slice(0, 12)}`;
}

export function workspaceHome(path: string, home?: string): string {
  return home ?? join(path, '.harness');
}

/** 读已有记录；文件不存在/坏掉返回 null（坏记录不阻断启动）。 */
export function readWorkspaceRecord(home: string): Partial<Workspace> | null {
  const file = join(home, WORKSPACE_FILE);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as WorkspaceFile;
    if (typeof parsed.id !== 'string' || !parsed.id) return null;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : WORKSPACE_FORMAT_VERSION,
      id: parsed.id,
      path: typeof parsed.path === 'string' ? parsed.path : undefined,
      title: typeof parsed.title === 'string' && parsed.title ? parsed.title : undefined,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 打开（或首次登记）一个工作区。
 *
 * @param input 目录路径；必须存在
 * @param options.home `.harness` 的位置，默认 `<工作区>/.harness`
 * @param options.title 显式标题（不传则沿用记录或目录名）
 */
export function ensureWorkspace(input: string, options: { home?: string; title?: string } = {}): Workspace {
  const path = canonicalWorkspacePath(input);
  const home = workspaceHome(path, options.home);
  const existing = readWorkspaceRecord(home);
  const now = nowIso();

  // 记录跟着目录走：目录换位置时路径必须跟着改，否则归属校验会拒绝自己的会话。
  // id 保持不变 —— 它标识的是"这块工作"，不是"这个路径拼写"。
  const samePath = existing?.path === undefined || existing.path === path;
  const workspace: Workspace = {
    version: WORKSPACE_FORMAT_VERSION,
    id: existing?.id ?? derivedWorkspaceId(path),
    path,
    title: options.title ?? (samePath ? existing?.title : undefined) ?? defaultWorkspaceTitle(path),
    createdAt: existing?.createdAt ?? now,
    updatedAt: samePath ? (existing?.updatedAt ?? now) : now,
    persisted: false,
  };

  try {
    mkdirSync(home, { recursive: true });
    const payload = {
      version: workspace.version,
      id: workspace.id,
      path: workspace.path,
      title: workspace.title,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
    writeFileSync(join(home, WORKSPACE_FILE), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    workspace.persisted = true;
  } catch {
    // 只读工作区也要能跑：id 由路径派生，行为可复现，只是标题改不了。
  }

  return workspace;
}

/** 给 CLI/日志用的一行描述。 */
export function describeWorkspace(workspace: Workspace): string {
  const persisted = workspace.persisted ? '' : ' · 记录未落盘（只读）';
  return `${workspace.title} · ${workspace.id} · ${workspace.path}${persisted}`;
}

/**
 * 会话与工作区的归属校验。
 *
 * 会话 header 里记着 workspaceId 与 cwd。续跑时发现它们对不上就拒绝：
 * 让一个旧工作区的会话在新工作区里接着写文件，是最危险的一种"看起来没问题"。
 */
export function assertSessionWorkspace(meta: SessionMeta, workspace: Workspace): void {
  if (meta.workspaceId && meta.workspaceId !== workspace.id) {
    throw new HarnessError(
      'WORKSPACE_MISMATCH',
      `会话 ${meta.id} 属于工作区 ${meta.workspaceId}（${meta.cwd}），当前工作区是 ${workspace.id}（${workspace.path}）；` +
        '换工作区请新建会话',
      { sessionId: meta.id, expected: meta.workspaceId, actual: workspace.id },
    );
  }
  // 没有 workspaceId 的老会话：cwd 必须仍在当前工作区内（同路径或子目录），否则同样拒绝。
  // 用 path.relative 判断而不是字符串前缀：`C:\foo-bar` 不是 `C:\foo` 的子目录。
  if (!meta.workspaceId && meta.cwd) {
    const fromRoot = relative(resolve(workspace.path), resolve(meta.cwd));
    const inside = fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot));
    if (!inside) {
      throw new HarnessError(
        'WORKSPACE_MISMATCH',
        `会话 ${meta.id} 的 cwd（${meta.cwd}）不在当前工作区（${workspace.path}）内；换工作区请新建会话`,
        { sessionId: meta.id, cwd: meta.cwd, workspace: workspace.path },
      );
    }
  }
}

/** 由 env 里覆盖的工作区目录（`HARNESS_WORKSPACE`），没有则 undefined。 */
export function workspaceFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.HARNESS_WORKSPACE?.trim();
  return value ? resolve(value) : undefined;
}
