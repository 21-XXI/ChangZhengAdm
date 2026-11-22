/**
 * HarnessProfile：一个 agent 的"部署清单"。
 *
 * 它只描述**环境与权限**（模型、工具菜单、读写边界、沙箱、预算），
 * 不描述"遇到问题该用哪个工具" —— 那是模型自己的判断，harness 不替它做决定。
 */

import { existsSync, readFileSync } from 'node:fs';
import { HarnessError } from '../../../kernel/ids.ts';
import type { FsScope } from '../../../kernel/scope.ts';
import { UNRESTRICTED_SCOPE } from '../../../kernel/scope.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import type { SandboxMode, SandboxPolicy } from '../sandbox/types.ts';
import type { Acceptance } from '../../workflow/orchestrator/acceptance.ts';
import { createFileTools } from '../tools/files.ts';
import { createSearchTools } from '../tools/search.ts';
import type { SandboxLike } from '../shell/shell.ts';
import { createShellTool } from '../shell/shell.ts';
import { todoTool } from '../tools/todo.ts';
import { exportsTool } from '../tools/exports.ts';
import { createPtcTool } from '../../workflow/ptc/ptc.ts';

export type ToolId =
  | 'read'
  | 'write'
  | 'edit'
  | 'glob'
  | 'grep'
  | 'shell'
  | 'todo'
  | 'exports'
  | 'ptc';

export const TOOL_IDS: ToolId[] = [
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'shell',
  'todo',
  'exports',
  'ptc',
];

export interface ProfileModel {
  provider: string;
  model: string;
  baseUrl?: string;
  /** 从这个环境变量取 key，便于不同 agent 用不同账号 */
  apiKeyEnv?: string;
}

export interface HarnessProfile {
  id: string;
  name: string;
  /** 角色：align / plan / implement / verify / review / maintain …（自由文本，供编排器引用） */
  role: string;
  /** 执行后端：缺省 llm；codex/dsh 为外部 agent 壳 */
  backend?: string;
  /** 外部 agent 已获准写工作区 */
  externalApproved?: boolean;
  model: ProfileModel;
  tools: { include: ToolId[] };
  scope: FsScope;
  sandbox?: SandboxMode;
  /** 逐 profile 的上下文预算：窗口、是否自动压缩、阈值与保留比例 */
  compaction?: { enabled?: boolean; contextWindow?: number; thresholdRatio?: number; retainRatio?: number };
  budget?: { maxSteps?: number };
  /** 这个角色的验收口径：脚本判定优先于主观判断 */
  acceptance?: Acceptance[];
  notes?: string;
}

export interface ProfileFile {
  profiles: HarnessProfile[];
}

function fail(message: string): never {
  throw new HarnessError('PROFILE_INVALID', message);
}

function validateProfile(raw: unknown, index: number): HarnessProfile {
  const profile = raw as Partial<HarnessProfile>;
  const where = `第 ${index + 1} 个 profile`;
  if (typeof profile.id !== 'string' || !profile.id) fail(`${where} 缺少 id`);
  if (typeof profile.name !== 'string' || !profile.name) fail(`${where}（${profile.id}）缺少 name`);
  if (typeof profile.role !== 'string' || !profile.role) fail(`profile ${profile.id} 缺少 role`);
  if (!profile.model || typeof profile.model.provider !== 'string' || typeof profile.model.model !== 'string') {
    fail(`profile ${profile.id} 的 model 需要 { provider, model }`);
  }
  if (!profile.tools || !Array.isArray(profile.tools.include) || profile.tools.include.length === 0) {
    fail(`profile ${profile.id} 的 tools.include 至少要有一个工具`);
  }
  // 旧配置的 pwsh/bash 归一为 shell；工具目录只保留一个 shell。
  const normalized = [...new Set(profile.tools.include.map((tool) => (tool === 'pwsh' || tool === 'bash' ? 'shell' : tool)))];
  profile.tools = { include: normalized as ToolId[] };
  for (const tool of profile.tools.include) {
    if (!TOOL_IDS.includes(tool)) {
      fail(`profile ${profile.id} 引用了未知工具 "${tool}"；可用：${TOOL_IDS.join(', ')}`);
    }
  }
  if (!profile.scope || !Array.isArray(profile.scope.read) || !Array.isArray(profile.scope.write)) {
    fail(`profile ${profile.id} 的 scope 需要 { read: string[], write: string[] }`);
  }
  if (profile.acceptance !== undefined) {
    if (!Array.isArray(profile.acceptance)) fail(`profile ${profile.id} 的 acceptance 必须是数组`);
    for (const item of profile.acceptance) {
      const kind = (item as { kind?: string })?.kind;
      if (kind !== 'cmd' && kind !== 'script' && kind !== 'manual') {
        fail(`profile ${profile.id} 的验收项 kind 只能是 cmd / script / manual`);
      }
    }
  }
  return {
    id: profile.id,
    name: profile.name,
    role: profile.role,
    model: profile.model,
    tools: { include: profile.tools.include },
    scope: profile.scope,
    sandbox: profile.sandbox,
    compaction: profile.compaction,
    // 输入 token 闸门已移除；旧文件里的 maxInputTokens 在读取/保存时丢掉，只留步数保护
    budget: profile.budget?.maxSteps === undefined ? undefined : { maxSteps: profile.budget.maxSteps },
    acceptance: profile.acceptance,
    notes: profile.notes,
  };
}

/** 供配置台保存时复用同一套校验（不能让 UI 写出跑不起来的东西） */
export function validateProfiles(list: unknown): HarnessProfile[] {
  if (!Array.isArray(list) || list.length === 0) fail('profiles 需要是非空数组');
  const profiles = list.map((item, index) => validateProfile(item, index));
  const seen = new Set<string>();
  for (const profile of profiles) {
    if (seen.has(profile.id)) fail(`profile id 重复：${profile.id}`);
    seen.add(profile.id);
  }
  return profiles;
}

export function loadProfiles(path: string): HarnessProfile[] {
  if (!existsSync(path)) throw new HarnessError('PROFILE_NOT_FOUND', `找不到 profile 文件：${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new HarnessError('PROFILE_INVALID', `profile 文件不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
  }
  const list = (parsed as ProfileFile)?.profiles;
  if (!Array.isArray(list) || list.length === 0) fail('profile 文件需要形如 {"profiles":[...]}，且至少一个');
  return validateProfiles(list);
}

export function findProfile(profiles: HarnessProfile[], id: string): HarnessProfile {
  const found = profiles.find((profile) => profile.id === id);
  if (!found) {
    throw new HarnessError('PROFILE_NOT_FOUND', `没有 id 为 ${id} 的 profile；可用：${profiles.map((p) => p.id).join(', ')}`);
  }
  return found;
}

export interface BuildToolsOptions {
  sandbox?: SandboxLike;
  sandboxPolicy?: SandboxPolicy;
  /** 会话里另外注册过的工具（MCP 等）：PTC 程序也应该能用它们 */
  getTools?: () => ToolDef[];
}

/** 按 profile 的 include 组装工具集。菜单之外的工具一律不注册（不给模型看到）。 */
export function buildTools(profile: HarnessProfile, options: BuildToolsOptions = {}): ToolDef[] {
  const scope = profile.scope ?? UNRESTRICTED_SCOPE;
  const readOnly = options.sandboxPolicy?.mode === 'read-only' || profile.sandbox === 'read-only';
  const { readTool, writeTool, editTool } = createFileTools({ scope, readOnly });
  const { globTool, grepTool } = createSearchTools({ scope });

  const tools: ToolDef[] = [];
  // PTC 程序里能调用的工具：本 profile 的工具 + 会话里额外注册的（MCP）
  const ptcTool = createPtcTool({ getTools: () => [...tools, ...(options.getTools?.() ?? [])] });

  const byId: Record<ToolId, ToolDef | null> = {
    read: readTool,
    write: writeTool,
    edit: editTool,
    glob: globTool,
    grep: grepTool,
    todo: todoTool,
    exports: exportsTool,
    ptc: ptcTool,
    shell: null,
  };

  for (const id of profile.tools.include) {
    if (id === 'shell') {
      tools.push(
        createShellTool({
          sandbox: options.sandbox,
          policy: options.sandboxPolicy ?? { mode: 'workspace-write', workspaceRoot: process.cwd() },
        }),
      );
      continue;
    }
    const tool = byId[id];
    if (tool) tools.push(tool);
  }

  if (tools.length === 0) fail(`profile ${profile.id} 没有可用的工具`);
  return tools;
}

/** 给配置台用：估算某个 profile 每步要付的工具 schema 成本（粗估） */
export function estimateToolSchemaChars(tools: ToolDef[]): number {
  return tools.reduce((sum, tool) => sum + JSON.stringify(tool.parameters).length + tool.description.length + 40, 0);
}

export interface ToolCatalogEntry {
  id: ToolId;
  name: string;
  description: string;
  schemaChars: number;
  tokensApprox: number;
}

/** 配置台的工具清单：每个工具多大、值多少 token，勾选时当场看得见 */
export function toolCatalog(): ToolCatalogEntry[] {
  const file = createFileTools();
  const search = createSearchTools();
  const entries: Record<ToolId, ToolDef> = {
    read: file.readTool,
    write: file.writeTool,
    edit: file.editTool,
    glob: search.globTool,
    grep: search.grepTool,
    todo: todoTool,
    exports: exportsTool,
    ptc: createPtcTool({ getTools: () => [] }),
    shell: createShellTool(),
  };

  return TOOL_IDS.map((id) => {
    const tool = entries[id];
    const schemaChars = JSON.stringify(tool.parameters).length + tool.description.length + 40;
    return {
      id,
      name: tool.name,
      description: tool.description.split('\n')[0].slice(0, 120),
      schemaChars,
      tokensApprox: Math.ceil(schemaChars / 4),
    };
  });
}

