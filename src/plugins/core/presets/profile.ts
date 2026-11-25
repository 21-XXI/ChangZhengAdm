/**
 * HarnessProfile：一个 agent 的"部署清单"。
 *
 * 它只描述**环境与权限**（模型、工具菜单、读写边界、沙箱、预算），
 * 不描述"遇到问题该用哪个工具" —— 那是模型自己的判断，harness 不替它做决定。
 */

import type { FsScope } from '../../../kernel/scope.ts';
import { UNRESTRICTED_SCOPE } from '../../../kernel/scope.ts';
import { HarnessError } from '../../../kernel/ids.ts';
import type { ToolDef } from '../../../kernel/tools/registry.ts';
import type { SandboxMode, SandboxPolicy } from '../sandbox/types.ts';
import type { Acceptance } from '../../workflow/orchestrator/acceptance.ts';
import { createFileTools } from '../tools/files.ts';
import { createSearchTools } from '../tools/search.ts';
import { createWebFetchTool, createWebSearchTool } from '../tools/web.ts';
import type { SandboxLike } from '../shell/shell.ts';
import { createShellTool } from '../shell/shell.ts';
import { todoTool } from '../tools/todo.ts';
import { exportsTool } from '../tools/exports.ts';
import { createPtcTool } from '../../workflow/ptc/ptc.ts';

export type ToolId =
  | 'read'
  | 'write'
  | 'edit'
  | 'apply_patch'
  | 'glob'
  | 'grep'
  | 'shell'
  | 'todo'
  | 'exports'
  | 'web_fetch'
  | 'web_search'
  | 'ptc';

export const TOOL_IDS: ToolId[] = [
  'read',
  'write',
  'edit',
  'apply_patch',
  'glob',
  'grep',
  'shell',
  'todo',
  'exports',
  'web_fetch',
  'web_search',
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
  /** 外部 agent 已获准使用宿主网络（Web 无逐次审批通道时用） */
  externalNetworkApproved?: boolean;
  model: ProfileModel;
  tools: { include: ToolId[] };
  scope: FsScope;
  sandbox?: SandboxMode;
  /** 逐 profile 的上下文预算：窗口、是否自动压缩、阈值与保留比例 */
  compaction?: { enabled?: boolean; contextWindow?: number; thresholdRatio?: number; retainRatio?: number };
  budget?: { maxSteps?: number; maxTokens?: number; maxCostUsd?: number };
  /** 这个角色的验收口径：脚本判定优先于主观判断 */
  acceptance?: Acceptance[];
  notes?: string;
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
  const { readTool, writeTool, editTool, applyPatchTool } = createFileTools({ scope, readOnly });
  const { globTool, grepTool } = createSearchTools({ scope });

  const tools: ToolDef[] = [];
  // PTC 程序里能调用的工具：本 profile 的工具 + 会话里额外注册的（MCP）
  const ptcTool = createPtcTool({ getTools: () => [...tools, ...(options.getTools?.() ?? [])] });

  const byId: Record<ToolId, ToolDef | null> = {
    read: readTool,
    write: writeTool,
    edit: editTool,
    apply_patch: applyPatchTool,
    glob: globTool,
    grep: grepTool,
    todo: todoTool,
    exports: exportsTool,
    web_fetch: createWebFetchTool(),
    web_search: createWebSearchTool(),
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

  if (tools.length === 0) throw new HarnessError('PROFILE_INVALID', `profile ${profile.id} 没有可用的工具`);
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
    apply_patch: file.applyPatchTool,
    glob: search.globTool,
    grep: search.grepTool,
    todo: todoTool,
    exports: exportsTool,
    web_fetch: createWebFetchTool(),
    web_search: createWebSearchTool(),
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

