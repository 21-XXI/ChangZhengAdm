/**
 * PluginContext 的具体实现：共享注册表 + 每个插件独立的 effect 账本。
 *
 * 关键点：注册不是全局裸写，而是挂到插件自己的 disposer 上；host 卸载插件时
 * 逆序执行，工具/提示词/路由会一起消失。这样"禁用插件"才是真的禁用。
 */

import { HarnessError } from '../ids.ts';
import type { LlmAdapter } from '../events.ts';
import type { PromptSection } from '../prompt/sections.ts';
import type { ToolDef } from '../tools/registry.ts';
import type {
  HarnessPlugin,
  PluginCommand,
  PluginContext,
  PluginManifest,
  PluginMode,
  PluginWebRoute,
} from './types.ts';

export interface PluginState {
  services: Map<string, unknown>;
  tools: Map<string, ToolDef>;
  prompt: PromptSection[];
  modes: Map<string, PluginMode>;
  llm: Map<string, LlmAdapter>;
  sandbox: Map<string, unknown>;
  commands: Map<string, PluginCommand>;
  routes: PluginWebRoute[];
  presets: Map<string, Map<string, unknown>>;
  listeners: Map<string, Array<(event: { type: string; data: unknown }) => void>>;
}

export function createPluginState(): PluginState {
  return {
    services: new Map(),
    tools: new Map(),
    prompt: [],
    modes: new Map(),
    llm: new Map(),
    sandbox: new Map(),
    commands: new Map(),
    routes: [],
    presets: new Map(),
    listeners: new Map(),
  };
}

function conflict(kind: string, id: string): never {
  throw new HarnessError('PLUGIN_CONFLICT', `${kind} 已注册：${id}`);
}

export interface ContextHandle {
  context: PluginContext;
  dispose: () => void;
}

export function createPluginContext(
  state: PluginState,
  manifest: PluginManifest,
  plugin: HarnessPlugin,
  logger: (message: string) => void = console.log,
): ContextHandle {
  if (plugin.id !== manifest.id) {
    throw new HarnessError(
      'PLUGIN_ID_MISMATCH',
      `插件 id 不一致：manifest=${manifest.id} plugin=${plugin.id}`,
    );
  }

  const config = Object.freeze({ ...(manifest.config ?? {}) });
  const effects: Array<() => void> = [];
  let disposed = false;

  const addEffect = (fn: () => void): (() => void) => {
    let removed = false;
    const once = () => {
      if (removed) return;
      removed = true;
      fn();
    };
    effects.push(once);
    return once;
  };

  const context: PluginContext = {
    id: manifest.id,
    config,
    log(message) {
      logger(`[plugin:${manifest.id}] ${message}`);
    },
    effect(fn) {
      if (disposed) throw new HarnessError('PLUGIN_DISPOSED', `插件已卸载：${manifest.id}`);
      return addEffect(fn);
    },
    service<T>(name: string): T | undefined {
      return state.services.get(name) as T | undefined;
    },
    provide<T>(name: string, value: T) {
      if (state.services.has(name)) conflict('service', name);
      state.services.set(name, value);
      return addEffect(() => {
        if (state.services.get(name) === value) state.services.delete(name);
      });
    },
    tools: {
      register(tool: ToolDef) {
        if (state.tools.has(tool.name)) conflict('tool', tool.name);
        state.tools.set(tool.name, tool);
        return addEffect(() => {
          if (state.tools.get(tool.name) === tool) state.tools.delete(tool.name);
        });
      },
      catalog() {
        return [...state.tools.values()];
      },
    },
    prompt: {
      section(section: PromptSection) {
        state.prompt.push(section);
        return addEffect(() => {
          const index = state.prompt.indexOf(section);
          if (index !== -1) state.prompt.splice(index, 1);
        });
      },
      sections() {
        return [...state.prompt];
      },
    },
    modes: {
      register(mode: PluginMode) {
        if (state.modes.has(mode.id)) conflict('mode', mode.id);
        state.modes.set(mode.id, mode);
        return addEffect(() => {
          if (state.modes.get(mode.id) === mode) state.modes.delete(mode.id);
        });
      },
      list() {
        return [...state.modes.values()];
      },
    },
    llm: {
      register(id: string, adapter: LlmAdapter) {
        if (state.llm.has(id)) conflict('llm', id);
        state.llm.set(id, adapter);
        return addEffect(() => {
          if (state.llm.get(id) === adapter) state.llm.delete(id);
        });
      },
      get(id: string) {
        return state.llm.get(id);
      },
    },
    sandbox: {
      register(id: string, backend: unknown) {
        if (state.sandbox.has(id)) conflict('sandbox', id);
        state.sandbox.set(id, backend);
        return addEffect(() => {
          if (state.sandbox.get(id) === backend) state.sandbox.delete(id);
        });
      },
      get(id: string) {
        return state.sandbox.get(id);
      },
    },
    commands: {
      register(command: PluginCommand) {
        if (state.commands.has(command.id)) conflict('command', command.id);
        state.commands.set(command.id, command);
        return addEffect(() => {
          if (state.commands.get(command.id) === command) state.commands.delete(command.id);
        });
      },
      list() {
        return [...state.commands.values()];
      },
    },
    web: {
      route(route: PluginWebRoute) {
        if (state.routes.some((item) => item.method === route.method && item.path === route.path)) {
          conflict('route', `${route.method} ${route.path}`);
        }
        state.routes.push(route);
        return addEffect(() => {
          const index = state.routes.indexOf(route);
          if (index !== -1) state.routes.splice(index, 1);
        });
      },
      routes() {
        return [...state.routes];
      },
    },
    presets: {
      register(kind: string, id: string, value: unknown) {
        let bucket = state.presets.get(kind);
        if (!bucket) {
          bucket = new Map();
          state.presets.set(kind, bucket);
        }
        if (bucket.has(id)) conflict(`preset:${kind}`, id);
        bucket.set(id, value);
        return addEffect(() => {
          if (bucket?.get(id) === value) bucket.delete(id);
        });
      },
      get(kind: string, id: string) {
        return state.presets.get(kind)?.get(id);
      },
    },
    events: {
      on(type: string, handler: (event: { type: string; data: unknown }) => void) {
        const list = state.listeners.get(type) ?? [];
        list.push(handler);
        state.listeners.set(type, list);
        return addEffect(() => {
          const current = state.listeners.get(type);
          if (!current) return;
          const index = current.indexOf(handler);
          if (index !== -1) current.splice(index, 1);
          if (current.length === 0) state.listeners.delete(type);
        });
      },
    },
  };

  return {
    context,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const dispose of [...effects].reverse()) {
        try {
          dispose();
        } catch (error) {
          console.error(`[plugin:${manifest.id}] dispose 失败`, error);
        }
      }
      effects.length = 0;
    },
  };
}

export function emitPluginEvent(
  state: PluginState,
  type: string,
  data: unknown,
): void {
  for (const handler of state.listeners.get(type) ?? []) {
    try {
      handler({ type, data });
    } catch (error) {
      console.error(`插件事件监听失败 ${type}`, error);
    }
  }
}
