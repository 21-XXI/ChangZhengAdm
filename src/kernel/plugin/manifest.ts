/**
 * 插件清单：
 * - 根目录 plugins.json = 内置清单；
 * - .harness/plugins.json = 工作区覆盖（按 id 覆盖 enabled/config，可新增用户插件）。
 *
 * 覆盖不是替换整条：entry/requires 默认继承内置，enabled/config 可以局部覆盖。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessError } from '../ids.ts';
import type { HarnessPlugin, PluginEntry, PluginManifest } from './types.ts';

export interface PluginConfigFile {
  version?: number;
  plugins: PluginManifest[];
}

export function readPluginConfig(path: string): PluginConfigFile {
  if (!existsSync(path)) return { plugins: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new HarnessError(
      'PLUGIN_CONFIG_INVALID',
      `插件配置不是合法 JSON：${path}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const plugins = (parsed as { plugins?: unknown })?.plugins;
  if (!Array.isArray(plugins)) {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `插件配置需要形如 {"plugins":[...]}：${path}`);
  }
  return {
    version: Number((parsed as { version?: unknown }).version) || undefined,
    plugins: plugins.map((raw, index) => ({
      ...validateManifest(raw, `${path} 第 ${index + 1} 项`),
      baseDir: dirname(path),
    })),
  };
}

function validateManifest(raw: unknown, where: string): PluginManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `${where} 必须是对象`);
  }
  const manifest = raw as Partial<PluginManifest>;
  if (typeof manifest.id !== 'string' || !manifest.id.trim()) {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `${where} 缺少 id`);
  }
  if (manifest.requires !== undefined && !Array.isArray(manifest.requires)) {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `${where} 的 requires 必须是数组`);
  }
  if (manifest.enabled !== undefined && typeof manifest.enabled !== 'boolean') {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `${where} 的 enabled 必须是布尔值`);
  }
  if (manifest.required !== undefined && typeof manifest.required !== 'boolean') {
    throw new HarnessError('PLUGIN_CONFIG_INVALID', `${where} 的 required 必须是布尔值`);
  }
  return {
    id: manifest.id.trim(),
    version: typeof manifest.version === 'string' ? manifest.version : undefined,
    title: typeof manifest.title === 'string' ? manifest.title : undefined,
    description: typeof manifest.description === 'string' ? manifest.description : undefined,
    entry: typeof manifest.entry === 'string' ? manifest.entry : undefined,
    requires: Array.isArray(manifest.requires) ? manifest.requires.map(String) : undefined,
    enabled: manifest.enabled,
    required: manifest.required ?? undefined,
    config: manifest.config && typeof manifest.config === 'object'
      ? { ...(manifest.config as Record<string, unknown>) }
      : undefined,
  };
}

/** 内置优先、工作区按 id 覆盖；新 id 追加 */
export function mergePluginManifests(
  builtin: PluginManifest[],
  workspace: PluginManifest[],
): PluginManifest[] {
  const merged = new Map<string, PluginManifest>();
  for (const manifest of builtin) merged.set(manifest.id, { ...manifest });
  for (const manifest of workspace) {
    const existing = merged.get(manifest.id);
    merged.set(manifest.id, existing
      ? {
          ...existing,
          ...manifest,
          entry: manifest.entry ?? existing.entry,
          requires: manifest.requires ?? existing.requires,
          version: manifest.version ?? existing.version,
          title: manifest.title ?? existing.title,
          description: manifest.description ?? existing.description,
          enabled: manifest.enabled ?? existing.enabled,
          required: manifest.required ?? existing.required,
          // 仅覆盖 enabled/config 时，entry 仍按内置清单目录解析
          baseDir: manifest.entry ? manifest.baseDir : existing.baseDir,
          config: { ...(existing.config ?? {}), ...(manifest.config ?? {}) },
        }
      : { ...manifest });
  }
  return [...merged.values()];
}

export interface PluginManifestSources {
  root: string;
  workspace?: string;
}

/** 读根目录清单 + 工作区覆盖 */
export function loadPluginManifests(sources: PluginManifestSources): PluginManifest[] {
  const builtinPath = resolve(sources.root, 'plugins.json');
  const workspacePath = sources.workspace
    ? resolve(sources.workspace, '.harness', 'plugins.json')
    : undefined;
  const builtin = readPluginConfig(builtinPath).plugins;
  const workspace = workspacePath ? readPluginConfig(workspacePath).plugins : [];
  return mergePluginManifests(builtin, workspace);
}

export interface PluginLoadOptions {
  /** 根目录：内置插件 entry 相对它解析 */
  root: string;
  /** 工作区：用户插件 entry 相对 .harness/plugins 解析 */
  workspace?: string;
  /** 用户插件入口加载失败时回调；required 插件仍抛错 */
  onError?: (manifest: PluginManifest, error: unknown) => void;
  /** 热重载：给入口 URL 加时间戳，绕过 Node 的模块缓存 */
  bustCache?: boolean;
}

/** 动态 import 插件入口；TS 由 Node 24 直接擦除类型，无需构建 */
export async function loadPluginEntry(
  manifest: PluginManifest,
  options: PluginLoadOptions,
): Promise<PluginEntry> {
  if (!manifest.entry) {
    throw new HarnessError('PLUGIN_ENTRY_MISSING', `插件 ${manifest.id} 缺少 entry`);
  }
  const base = manifest.baseDir
    ?? (options.workspace ? join(options.workspace, '.harness') : options.root);
  const target = isAbsolute(manifest.entry) ? manifest.entry : resolve(base, manifest.entry);
  const inside = relative(base, target);
  if (inside.startsWith('..') || isAbsolute(inside)) {
    throw new HarnessError(
      'PLUGIN_ENTRY_OUTSIDE',
      `插件 ${manifest.id} 的入口越出插件目录：${manifest.entry}`,
    );
  }
  if (!existsSync(target)) {
    throw new HarnessError('PLUGIN_ENTRY_MISSING', `插件 ${manifest.id} 入口不存在：${target}`);
  }

  let module: { default?: HarnessPlugin; plugin?: HarnessPlugin };
  try {
    const href = pathToFileURL(target).href;
    module = await import(options.bustCache ? `${href}?v=${Date.now()}` : href);
  } catch (error) {
    throw new HarnessError(
      'PLUGIN_IMPORT_FAILED',
      `插件 ${manifest.id} 加载失败：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const plugin = module.default ?? module.plugin;
  if (!plugin || typeof plugin.setup !== 'function' || typeof plugin.id !== 'string') {
    throw new HarnessError('PLUGIN_INVALID', `插件 ${manifest.id} 没有导出 { id, setup }`);
  }
  return { manifest, plugin };
}

/** 按清单批量加载（禁用项跳过）；依赖顺序由 PluginHost 再做一次 */
export async function loadPluginEntries(
  manifests: PluginManifest[],
  options: PluginLoadOptions,
): Promise<PluginEntry[]> {
  const entries: PluginEntry[] = [];
  for (const manifest of manifests) {
    if (manifest.enabled === false) continue;
    try {
      entries.push(await loadPluginEntry(manifest, options));
    } catch (error) {
      if (manifest.required || !options.onError) throw error;
      options.onError(manifest, error);
    }
  }
  return entries;
}

/** 便于错误信息里显示配置来源 */
export function pluginConfigPath(root: string): string {
  return join(root, 'plugins.json');
}

export function workspacePluginConfigPath(workspace: string): string {
  return join(workspace, '.harness', 'plugins.json');
}

/** 内置插件默认 entry 相对根目录 */
