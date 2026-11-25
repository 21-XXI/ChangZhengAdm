/**
 * 插件契约：内核只认识这些接口，不认识具体工具、模式或 Web 实现。
 *
 * 设计原则（参考 DSH）：
 * - 注册是 effect：插件卸载时自动撤销；
 * - 插件只读已有事件，不新增 session event type；
 * - 插件之间不直接 import 实现，只通过 service / context 消费能力。
 */

import type { LlmAdapter } from '../events.ts';
import type { PromptSection } from '../prompt/sections.ts';
import type { ToolDef } from '../tools/registry.ts';

export interface PluginManifest {
  id: string;
  version?: string;
  /** 插件管理页显示名 / 说明（可选） */
  title?: string;
  description?: string;
  /** 相对插件目录的入口；in-memory 插件可省略 */
  entry?: string;
  requires?: string[];
  enabled?: boolean;
  /** 基础插件：始终加载，不允许工作区禁用 */
  required?: boolean;
  config?: Record<string, unknown>;
  /** 插件设置页用的极简 schema（properties/required/type） */
  configSchema?: import('./schema.ts').ConfigSchema;
  /** 内部字段：清单文件所在目录，用于解析 entry；用户配置里忽略 */
  baseDir?: string;
}

export interface PluginMode {
  id: string;
  label?: string;
  [key: string]: unknown;
}

export interface PluginWebRoute {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  handler: (req: unknown, res: unknown) => void | Promise<void>;
}

export interface PluginCommand {
  id: string;
  description?: string;
  run: (args: string[]) => void | Promise<void>;
}

export interface PluginContext {
  readonly id: string;
  readonly config: Readonly<Record<string, unknown>>;
  log(message: string): void;
  /** 注册一个卸载时执行的清理函数；返回同一个函数便于组合 */
  effect(fn: () => void): () => void;
  service<T>(name: string): T | undefined;
  provide<T>(name: string, value: T): () => void;
  tools: {
    register(tool: ToolDef): () => void;
    catalog(): ToolDef[];
  };
  prompt: {
    section(section: PromptSection): () => void;
    sections(): PromptSection[];
  };
  modes: {
    register(mode: PluginMode): () => void;
    list(): PluginMode[];
  };
  llm: {
    register(id: string, adapter: LlmAdapter): () => void;
    get(id: string): LlmAdapter | undefined;
  };
  sandbox: {
    register(id: string, backend: unknown): () => void;
    get(id: string): unknown;
  };
  commands: {
    register(command: PluginCommand): () => void;
    list(): PluginCommand[];
  };
  web: {
    route(route: PluginWebRoute): () => void;
    routes(): PluginWebRoute[];
  };
  presets: {
    register(kind: string, id: string, value: unknown): () => void;
    get(kind: string, id: string): unknown;
  };
  events: {
    on(type: string, handler: (event: { type: string; data: unknown }) => void): () => void;
  };
}

export interface HarnessPlugin {
  id: string;
  version?: string;
  setup(ctx: PluginContext, config?: Record<string, unknown>): void | Promise<void>;
}

export interface PluginEntry {
  manifest: PluginManifest;
  plugin: HarnessPlugin;
}

export interface PluginHostOptions {
  plugins?: PluginEntry[];
  logger?: (message: string) => void;
  /** 工作区插件加载失败时继续启动；required 插件仍会抛错 */
  continueOnError?: boolean;
  /** 热重载时重新加载插件入口（可带缓存破坏参数）；缺省则复用旧实例 */
  reload?: (manifest: PluginManifest) => Promise<PluginEntry>;
}
