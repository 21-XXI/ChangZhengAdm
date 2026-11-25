/**
 * 插件宿主：只负责生命周期，不解释业务。
 *
 * - 依赖拓扑排序；缺依赖 / 循环依赖直接失败；
 * - 每个插件有独立 effect 账本，卸载时逆序撤销；
 * - 服务是全局命名空间，重复注册视为错误；
 * - 不执行插件代码之外的任何"内置"分支 —— 原生功能也必须走插件。
 */

import { HarnessError } from '../ids.ts';
import type { ContextHandle, PluginState } from './context.ts';
import { createPluginContext, createPluginState } from './context.ts';
import type { PluginEntry, HarnessPlugin, PluginHostOptions, PluginManifest } from './types.ts';

interface LoadedPlugin {
  manifest: PluginManifest;
  plugin: HarnessPlugin;
  handle: ContextHandle;
}

/** 纯函数，便于单测和错误信息 */
export function resolvePluginOrder(manifests: PluginManifest[]): PluginManifest[] {
  const byId = new Map<string, PluginManifest>();
  for (const manifest of manifests) {
    if (!manifest.id || !/^[a-z][a-z0-9._-]*$/i.test(manifest.id)) {
      throw new HarnessError('PLUGIN_INVALID', `插件 id 不合法：${manifest.id || '(空)'}`);
    }
    if (byId.has(manifest.id)) {
      throw new HarnessError('PLUGIN_DUPLICATE', `插件 id 重复：${manifest.id}`);
    }
    byId.set(manifest.id, manifest);
  }

  const enabled = new Map(
    [...byId.entries()].filter(([, manifest]) => manifest.enabled !== false),
  );
  for (const manifest of byId.values()) {
    if (manifest.required && manifest.enabled === false) {
      throw new HarnessError(
        'PLUGIN_REQUIRED',
        `基础插件不能禁用：${manifest.id}（清理 .harness/plugins.json 里的 enabled:false）`,
      );
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const ordered: PluginManifest[] = [];

  const visit = (id: string, trail: string[]): void => {
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new HarnessError(
        'PLUGIN_CYCLE',
        `插件依赖成环：${[...trail, id].join(' → ')}`,
      );
    }
    const manifest = enabled.get(id);
    if (!manifest) return;
    visiting.add(id);
    for (const dependency of manifest.requires ?? []) {
      if (!byId.has(dependency)) {
        throw new HarnessError(
          'PLUGIN_MISSING_DEPENDENCY',
          `插件 ${id} 依赖不存在的插件：${dependency}`,
        );
      }
      if (!enabled.has(dependency)) {
        throw new HarnessError(
          'PLUGIN_DISABLED_DEPENDENCY',
          `插件 ${id} 依赖已禁用的插件：${dependency}`,
        );
      }
      visit(dependency, [...trail, id]);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(manifest);
  };

  for (const id of enabled.keys()) visit(id, []);
  return ordered;
}

export class PluginHost {
  readonly state: PluginState;
  private options: PluginHostOptions;
  private loaded: LoadedPlugin[] = [];
  private statuses: Array<{ id: string; state: 'loaded' | 'failed'; error?: string }> = [];
  private disposed = false;

  constructor(options: PluginHostOptions = {}) {
    this.options = options;
    this.state = createPluginState();
  }

  get loadedIds(): string[] {
    return this.loaded.map((item) => item.manifest.id);
  }

  /** 本次加载的状态（含失败原因），供插件页/CLI 展示 */
  status(): Array<{ id: string; state: 'loaded' | 'failed'; error?: string }> {
    return [...this.statuses];
  }

  service<T>(name: string): T | undefined {
    return this.state.services.get(name) as T | undefined;
  }

  async load(): Promise<void> {
    if (this.disposed) throw new HarnessError('PLUGIN_HOST_DISPOSED', '插件宿主已关闭');
    if (this.loaded.length > 0) {
      throw new HarnessError('PLUGIN_ALREADY_LOADED', '插件宿主已经加载过');
    }

    const entries = this.options.plugins ?? [];
    const byId = new Map<string, PluginEntry>();
    for (const entry of entries) {
      if (byId.has(entry.manifest.id)) {
        throw new HarnessError('PLUGIN_DUPLICATE', `插件 id 重复：${entry.manifest.id}`);
      }
      byId.set(entry.manifest.id, entry);
    }

    const ordered = resolvePluginOrder(entries.map((entry) => entry.manifest));
    const logger = this.options.logger ?? ((message: string) => console.log(message));

    try {
      for (const manifest of ordered) {
        const entry = byId.get(manifest.id);
        if (!entry) throw new HarnessError('PLUGIN_NOT_FOUND', `找不到插件：${manifest.id}`);
        const handle = createPluginContext(this.state, manifest, entry.plugin, logger);
        try {
          await entry.plugin.setup(handle.context, { ...(manifest.config ?? {}) });
        } catch (error) {
          handle.dispose();
          const message = error instanceof Error ? error.message : String(error);
          if (manifest.required || !this.options.continueOnError) throw error;
          this.statuses.push({ id: manifest.id, state: 'failed', error: message });
          logger(`[plugin] ${manifest.id} 加载失败：${message}`);
          continue;
        }
        this.loaded.push({ manifest, plugin: entry.plugin, handle });
        this.statuses.push({ id: manifest.id, state: 'loaded' });
      }
    } catch (error) {
      this.disposeLoaded();
      throw error;
    }
  }

  /** 热重载：先卸后装；失败时回退旧实例，保证服务不断 */
  async reload(id?: string): Promise<Array<{ id: string; state: 'loaded' | 'failed'; error?: string }>> {
    if (this.disposed) throw new HarnessError('PLUGIN_HOST_DISPOSED', '插件宿主已关闭');
    const targets = id ? this.loaded.filter((item) => item.manifest.id === id) : [...this.loaded];
    if (id && targets.length === 0) {
      throw new HarnessError('PLUGIN_NOT_FOUND', `找不到已加载的插件：${id}`);
    }
    const logger = this.options.logger ?? ((message: string) => console.log(message));
    const results: Array<{ id: string; state: 'loaded' | 'failed'; error?: string }> = [];

    for (const target of targets) {
      const manifestId = target.manifest.id;
      const oldPlugin = target.plugin;
      const oldManifest = target.manifest;
      const oldConfig = { ...(oldManifest.config ?? {}) };
      target.handle.dispose();
      try {
        const entry = this.options.reload
          ? await this.options.reload(oldManifest)
          : { manifest: oldManifest, plugin: oldPlugin };
        if (entry.manifest.id !== manifestId) {
          throw new HarnessError('PLUGIN_INVALID', `重载后的插件 id 变了：${manifestId} → ${entry.manifest.id}`);
        }
        const handle = createPluginContext(this.state, entry.manifest, entry.plugin, logger);
        try {
          await entry.plugin.setup(handle.context, { ...(entry.manifest.config ?? {}) });
        } catch (error) {
          handle.dispose();
          throw error;
        }
        target.plugin = entry.plugin;
        target.manifest = entry.manifest;
        target.handle = handle;
        this.setStatus(manifestId, 'loaded');
        results.push({ id: manifestId, state: 'loaded' });
        logger(`[plugin] ${manifestId} 已热重载`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // 回退旧实例：热重载失败不应把本来可用的插件弄没
        try {
          const handle = createPluginContext(this.state, oldManifest, oldPlugin, logger);
          await oldPlugin.setup(handle.context, oldConfig);
          target.plugin = oldPlugin;
          target.manifest = oldManifest;
          target.handle = handle;
          this.setStatus(manifestId, 'failed', `${message}（已回退旧实例）`);
          results.push({ id: manifestId, state: 'failed', error: message });
          logger(`[plugin] ${manifestId} 热重载失败，已回退旧实例：${message}`);
        } catch (fallbackError) {
          this.loaded = this.loaded.filter((item) => item !== target);
          const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          this.setStatus(manifestId, 'failed', `${message}；回退也失败：${fallbackMessage}`);
          results.push({ id: manifestId, state: 'failed', error: message });
          logger(`[plugin] ${manifestId} 热重载失败且无法回退：${fallbackMessage}`);
        }
      }
    }
    return results;
  }

  private setStatus(id: string, state: 'loaded' | 'failed', error?: string): void {
    const existing = this.statuses.find((item) => item.id === id);
    if (existing) {
      existing.state = state;
      existing.error = error;
    } else {
      this.statuses.push({ id, state, error });
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeLoaded();
  }

  private disposeLoaded(): void {
    for (const item of [...this.loaded].reverse()) item.handle.dispose();
    this.loaded = [];
  }
}
