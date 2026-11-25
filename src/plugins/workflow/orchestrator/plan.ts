/**
 * 计划器：把 brief 变成任务图。
 *
 * 三条纪律：
 * 1. 输出必须是**可校验的 JSON**，解析失败就报错并保留原文 —— 不做"猜它想说什么"。
 * 2. 节点必须内联一份 role；不再有全局 profile/角色注册表。
 * 3. 节点数有上限：任务图是给人看的，超过 12 个节点说明切分出了问题。
 */

import type { LlmAdapter } from '../../../kernel/events.ts';
import type { HarnessProfile, ToolId } from '../../core/presets/profile.ts';
import { TOOL_IDS } from '../../core/presets/profile.ts';
import type { ProjectEnv } from '../../core/environment/probe.ts';
import type { RoleSpec, TaskGraph, TaskNode } from './types.ts';

const MAX_NODES = 12;

const PLANNER_SYSTEM = [
  '你是任务编排器。把用户的项目目标拆成一个**串行可执行**的任务图，输出 JSON，不要任何解释文字。',
  '',
  '输出格式：',
  '{"nodes":[{"id":"n1","title":"…","role":{"name":"角色名","tools":["read","write","edit","glob","grep","todo","shell"],"scope":{"read":["**"],"write":["src/**"]},"sandbox":"workspace-write","notes":"这一步的职责"},"instruction":"…","dependsOn":[],"acceptance":[{"kind":"cmd","cmd":"…","expect":{"exitCode":0}}]}]}',
  '',
  '规则：',
  '- 节点按依赖排序，dependsOn 只能引用前面出现过的 id。',
  '- instruction 要具体到"这一步做什么"，不要复述整个项目目标（那是 brief 的事）。',
  '- 每个实现类节点尽量给一条可执行的 acceptance（cmd 或 script）；给不出就省略。',
  '- 能用脚本判定的事不要写成"检查代码质量"这种主观标准。',
  '- 依赖多个上游、且上游是"调查/定位"类节点时，可在该节点加 context：[{"kind":"artifact","from":["上游id"]}]；不写则自动注入全部上游产物。',
  '- 每个节点必须内联 role：name、tools、scope；model/sandbox 可省略。',
  `- 最多 ${MAX_NODES} 个节点。`,
].join('\n');

export interface PlanOptions {
  brief: string;
  llm: LlmAdapter;
  model: string;
  /** long-horizon 模式的默认 agent；兼容旧调用可传 profiles */
  agent?: HarnessProfile;
  /** @deprecated 旧调用兼容；新代码只传 agent */
  profiles?: HarnessProfile[];
  env: ProjectEnv;
  signal: AbortSignal;
  reasoningEffort?: 'low' | 'medium' | 'high';
  maxNodes?: number;
  /** 短任务不拆分的阈值；0 表示关闭闸门。默认 80 字符 */
  singleNodeChars?: number;
}

export interface PlanResult {
  graph: TaskGraph;
  /** 模型的原始输出，便于排查"它到底写了什么" */
  raw: string;
}

/** 从模型输出里取出第一个 JSON 对象（允许 ```json 围栏与前后解释）。 */
export function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`输出里没有 JSON 对象：${text.slice(0, 300)}`);
  }
  return candidate.slice(start, end + 1);
}

/**
 * 节点角色有两种：引用已存在的角色/ profile，或者在节点上内联一份 role 覆盖。
 * 内联覆盖让"默认不配角色"成立：系统 agent 用内建角色起图，任务视图只改需要改的那个节点。
 */
function normalizeMcpNames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    .map((name) => name.trim())
    .slice(0, 32);
}

function validateRole(raw: unknown, nodeId: string): RoleSpec {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`节点 ${nodeId} 缺少 role（节点自己的执行配置）`);
  }
  const role = raw as Partial<RoleSpec>;
  if (!Array.isArray(role.tools) || role.tools.length === 0) {
    throw new Error(`节点 ${nodeId} 的 role.tools 至少要有一个工具`);
  }
  const tools = [...new Set((role.tools as string[]).map((tool) => (tool === 'pwsh' || tool === 'bash' ? 'shell' : tool)))];
  for (const tool of tools) {
    if (!TOOL_IDS.includes(tool as ToolId)) {
      throw new Error(`节点 ${nodeId} 的 role 引用了未知工具 "${String(tool)}"`);
    }
  }
  if (!role.scope || !Array.isArray(role.scope.read) || !Array.isArray(role.scope.write)) {
    throw new Error(`节点 ${nodeId} 的 role.scope 需要 { read: string[], write: string[] }`);
  }
  return {
    name: typeof role.name === 'string' ? role.name : undefined,
    backend: typeof role.backend === 'string' && role.backend ? role.backend : undefined,
    tools: tools as ToolId[],
    scope: {
      read: role.scope.read.map(String),
      write: role.scope.write.map(String),
      deny: Array.isArray(role.scope.deny) ? role.scope.deny.map(String) : undefined,
    },
    model: role.model && typeof role.model === 'object' &&
      (typeof role.model.provider === 'string' && role.model.provider || typeof role.model.model === 'string' && role.model.model)
      ? {
          provider: typeof role.model.provider === 'string' && role.model.provider ? role.model.provider : undefined,
          model: typeof role.model.model === 'string' && role.model.model ? role.model.model : undefined,
        }
      : undefined,
    sandbox: role.sandbox,
    notes: typeof role.notes === 'string' ? role.notes : undefined,
    mcpTools: normalizeMcpNames(role.mcpTools),
  };
}

function validateNodes(raw: unknown, maxNodes: number): TaskNode[] {
  const list = (raw as { nodes?: unknown })?.nodes;
  if (!Array.isArray(list) || list.length === 0) throw new Error('计划器没有返回任何节点');
  if (list.length > maxNodes) throw new Error(`节点数 ${list.length} 超过上限 ${maxNodes}，请先收紧任务切分`);

  const seen = new Set<string>();
  const nodes: TaskNode[] = [];

  list.forEach((item, index) => {
    const node = item as Partial<TaskNode>;
    const where = `第 ${index + 1} 个节点`;
    if (typeof node.id !== 'string' || !node.id) throw new Error(`${where} 缺少 id`);
    if (seen.has(node.id)) throw new Error(`节点 id 重复：${node.id}`);
    if (typeof node.title !== 'string' || !node.title) throw new Error(`节点 ${node.id} 缺少 title`);
    const role = validateRole((node as { role?: unknown }).role, node.id);
    if (typeof node.instruction !== 'string' || !node.instruction) {
      throw new Error(`节点 ${node.id} 缺少 instruction`);
    }
    const dependsOn = Array.isArray(node.dependsOn) ? node.dependsOn.map(String) : [];
    seen.add(node.id);
    nodes.push({
      id: node.id,
      title: node.title,
      profile: role.name ?? node.id,
      role,
      instruction: node.instruction,
      dependsOn,
      acceptance: Array.isArray(node.acceptance) ? node.acceptance : undefined,
      context: Array.isArray(node.context)
        ? node.context.filter((source) => (source as { kind?: string })?.kind === 'artifact')
        : undefined,
      mcpTools: normalizeMcpNames(node.mcpTools),
    });
  });

  // 依赖校验分两遍：编辑画布时连线可能指向数组后面的节点（例如把后一个角色接到前一个），
  // 顺序由执行器拓扑排序解决；这里只负责"引用必须存在"和"不能成环"。
  const ids = new Set(nodes.map((node) => node.id));
  for (const node of nodes) {
    for (const dependency of node.dependsOn) {
      if (!ids.has(dependency)) {
        throw new Error(`节点 ${node.id} 依赖了未定义的节点 ${dependency}`);
      }
      if (dependency === node.id) {
        throw new Error(`节点 ${node.id} 不能依赖自己`);
      }
    }
  }
  assertAcyclic(nodes);
  return nodes;
}

/** 存盘/计划都要挡住环：执行器虽然也会拒，但让用户保存成功再运行失败是更差的体验 */
function assertAcyclic(nodes: TaskNode[]): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  const visit = (id: string): void => {
    if (done.has(id)) return;
    if (visiting.has(id)) throw new Error(`任务图存在环：节点 ${id} 依赖回到了自己`);
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id);
    done.add(id);
  };
  for (const node of nodes) visit(node.id);
}

/**
 * "值不值得拆"的闸门：短、且没有多步标记的任务，直接给单节点图。
 *
 * 为什么要有它：实测里一句 4 步能答的问答被切成 5 个节点，
 * 每个节点都要重付 system prompt + 工具 schema，成本直接翻 40 倍。
 */
export function shouldSingleNode(brief: string, maxChars = 80): boolean {
  const text = brief.trim();
  if (maxChars <= 0) return false;
  if (text.length > maxChars) return false;
  const multiStep = /(然后|接着|并且|再.{0,4}(?:做|改|跑|生成)|先.{0,8}再|步骤|第[一二三四五1-5]步|[；;]|\n\s*(?:[-*]|\d+[.)]))/;
  return !multiStep.test(text);
}

function fallbackAgent(input?: HarnessProfile): HarnessProfile {
  if (input) return input;
  return {
    id: 'agent',
    name: 'agent',
    role: '',
    model: { provider: 'deepseek', model: 'deepseek-chat' },
    tools: { include: ['read', 'write', 'edit', 'glob', 'grep', 'todo', 'shell'] },
    scope: { read: ['**'], write: ['**'], deny: ['**/.env', '**/.git/**'] },
    sandbox: 'workspace-write',
    notes: '',
  };
}

function roleFromAgent(agent: HarnessProfile, name?: string): RoleSpec {
  return {
    name: name ?? (agent.name && agent.name !== 'agent' ? agent.name : '执行者'),
    tools: agent.tools.include,
    scope: agent.scope,
    model: { provider: agent.model.provider, model: agent.model.model },
    sandbox: agent.sandbox,
  };
}

function singleNodeGraph(brief: string, agent: HarnessProfile): TaskGraph {
  return {
    id: `graph_${Date.now().toString(36)}`,
    brief,
    nodes: [
      {
        id: 'n1',
        title: '直接完成',
        role: roleFromAgent(agent),
        instruction: brief,
        dependsOn: [],
      },
    ],
  };
}

/** 校验任意来源的任务图（编辑器保存、手写 JSON 都要过这一关） */
export function validateTaskGraph(input: unknown, agentOrKnown: HarnessProfile | string[], maxNodes = MAX_NODES): TaskGraph {
  const agent = Array.isArray(agentOrKnown)
    ? { ...fallbackAgent(), id: agentOrKnown[0] ?? 'agent', name: agentOrKnown[0] ?? 'agent' }
    : agentOrKnown;
  const graph = input as Partial<TaskGraph> & { nodes?: unknown };
  if (!graph || typeof graph !== 'object') throw new Error('任务图必须是对象');
  const migrated = Array.isArray(graph.nodes)
    ? graph.nodes.map((node) => {
        const raw = node as unknown as Record<string, unknown>;
        // 旧图只有 profile：迁移成节点 role，profile 名只作显示名。
        if (!raw.role && typeof raw.profile === 'string' && raw.profile) {
          return { ...raw, role: roleFromAgent(agent, raw.profile) };
        }
        if (raw.role && typeof raw.role === 'object' && !(raw.role as { name?: string }).name && typeof raw.profile === 'string') {
          return { ...raw, role: { ...(raw.role as object), name: raw.profile } };
        }
        return raw;
      })
    : graph.nodes;
  const nodes = validateNodes({ nodes: migrated }, maxNodes);
  return {
    id: typeof graph.id === 'string' && graph.id ? graph.id : `graph_${Date.now().toString(36)}`,
    brief: typeof graph.brief === 'string' ? graph.brief : '',
    nodes,
  };
}

export async function planGraph(options: PlanOptions): Promise<PlanResult> {
  const agent = fallbackAgent(options.agent ?? options.profiles?.[0]);
  const gateChars = options.singleNodeChars ?? 80;
  if (shouldSingleNode(options.brief, gateChars)) {
    return {
      graph: singleNodeGraph(options.brief, agent),
      raw: '(闸门：短任务不拆分，未调用计划器)',
    };
  }

  const envLines = [
    `平台：${options.env.os} · shell：${options.env.shell.kind}`,
    `包管理器：${options.env.packageManager ?? '未探测到'} · 语言：${options.env.languages.join(', ') || '未探测到'}`,
    `测试命令：${options.env.testCommand ?? '无'}`,
  ].join('\n');

  const user = [
    '## 项目目标（brief）',
    options.brief,
    '',
    '## 环境事实',
    envLines,
    '',
    '## 默认 agent（未写字段时可继承）',
    `工具：${agent.tools.include.join('/')}`,
    `可写：${agent.scope.write.join(',') || '无（只读）'}`,
    '',
    '请输出任务图 JSON。',
  ].join('\n');

  let text = '';
  let error: string | undefined;
  for await (const chunk of options.llm.stream({
    model: options.model,
    messages: [
      { role: 'system', content: PLANNER_SYSTEM },
      { role: 'user', content: user },
    ],
    signal: options.signal,
    reasoningEffort: options.reasoningEffort,
  })) {
    if (chunk.kind === 'text') text += chunk.delta;
    if (chunk.kind === 'finish' && chunk.reason === 'error') error = chunk.error?.message ?? '计划器请求失败';
  }
  if (error) throw new Error(`计划失败：${error}`);

  try {
    const parsed = JSON.parse(extractJson(text)) as { nodes: unknown };
    const nodes = validateNodes(
      {
        nodes: Array.isArray(parsed.nodes)
          ? parsed.nodes.map((node) => {
              const raw = node as unknown as Record<string, unknown>;
              if (!raw.role && typeof raw.profile === 'string' && raw.profile) {
                return { ...raw, role: roleFromAgent(agent, raw.profile) };
              }
              return raw;
            })
          : parsed.nodes,
      },
      options.maxNodes ?? MAX_NODES,
    );
    return {
      graph: {
        id: `graph_${Date.now().toString(36)}`,
        brief: options.brief,
        nodes,
      },
      raw: text,
    };
  } catch (error) {
    // 计划器产出不合法：不偷偷造角色，退回单节点 long-horizon agent。
    return {
      graph: singleNodeGraph(options.brief, agent),
      raw: `(计划失败，已回退单节点：${error instanceof Error ? error.message : String(error)})\n${text}`,
    };
  }
}

