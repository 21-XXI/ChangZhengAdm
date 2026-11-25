/**
 * 工作模式：一个会话"怎么干活"的部署选择。
 *
 * 这不是给模型看的又一个开关，而是三种**执行结构**，差别在谁在跑循环：
 *
 * - standard：单 agent 循环。一句话进来的就是这一轮的全部目标。
 * - long-horizon：编排者结构。先对齐契约（目标/非目标/完成判据/约束/角色），
 *   再拆任务图，再把每个节点派给一个角色 agent，逐节点过验收；产物靠 artifact 交接。
 * - ptc：程序化批处理。模型写一小段 JS，在一次工具调用里批量调用工具（PTC 运行时）。
 *
 * 三条纪律：
 * 1. 模式决定**循环结构**，不替模型选工具（工具菜单仍由 profile 决定）。
 * 2. 模式的提示词必须是**会话期间稳定**的前缀，不能每轮重写（破坏前缀缓存）。
 * 3. 模式是会话属性：换模式 = 新会话；续跑沿用原模式。
 */

import type { PromptSection } from '../../../kernel/prompt/sections.ts';
import { HarnessError } from '../../../kernel/ids.ts';

/** 内建模式是这三个，但插件可以注册任意 id，所以类型面按 string 处理 */
export type WorkMode = string;

export interface ModeSpec {
  id: WorkMode;
  /** 界面上显示的全名 */
  label: string;
  /** 徽章/列表里的短名 */
  badge: string;
  /** 一句话说明“它是什么” */
  tagline: string;
  /** “什么时候该选它”，给人和模型都看的判断依据 */
  whenToUse: string;
  /** 这个模式由谁驱动：单会话循环，还是编排器 */
  driver: 'agent' | 'orchestrator';
  /** profile 里没写也会自动加上的工具 */
  addsTools: string[];
  /** 需要 --profile 提供角色（编排器按 profile 派活） */
  requiresProfiles: boolean;
  /** 进系统提示词的稳定工作方式；空串 = 不追加（标准模式保持原提示词） */
  prompt: string;
}

const STANDARD_PROMPT = '';

const LONG_HORIZON_PROMPT = [
  '## 工作模式：长程任务（默认系统 agent 编排）',
  '',
  '你是这个对话的默认系统 agent，也是长程任务的编排者。先对话，再动手；不要一上来就改文件。',
  '',
  '### 1. 对齐（用 ask_user 询问框）',
  '- 目标、边界、完成判据有歧义时，用 `ask_user` 提**一个**关键问题；有选项就给 2–4 个可点选项，别在正文里列一堆问题让用户自己对照。',
  '- 一次只问一个；拿到回答再决定要不要问下一个。能从仓库/环境里读出来的，不要问。',
  '- 目标已经清楚就不要为了走流程提问，直接进入编排。',
  '- 完成判据优先可执行（命令、退出码、断言）；写不出就明确说“人工判定”。',
  '',
  '### 2. 编排（task_plan）',
  '- 目标清楚后调用 `task_plan`，把任务拆成角色 + 依赖 + 验收。',
  '- 角色默认不配：内建 implement（动手）/ verify（脚本验证）/ review（只读审核）已经可用，不需要先建 profile。',
  '- 节点指令只写“这一步做什么”，不要复述整个目标；能一个节点做完就别拆。',
  '- 调用后用一句话汇报角色与节点，等用户确认（或按用户的明确授权直接执行）。',
  '',
  '### 3. 执行（task_run）与门禁',
  '- 用户确认后调用 `task_run`。每个节点是新会话，逐节点过验收；失败只回灌失败项。',
  '- 账本（input/output/steps/retries）会显示在运行里；**长程任务不设 token 上下限，只记录用量**。',
  '- 节点默认带 shell，但每次执行会走用户审批（Web 弹窗 / 终端 y-N）：需要跑测试或命令时直接用，别假设会被自动拒绝。',
  '- 用户的权限模式会覆盖节点：只读模式下写工具与 shell 会被拒绝；完全访问模式不再逐次询问。',
  '',
  '### 4. 工具与 MCP',
  '- 已连接的 MCP 工具会对系统 agent 自动启用；角色执行时按节点指令自动匹配，任务视图里也能显式勾选。',
  '- 如果现有工具不够（缺浏览器/数据库/GitHub 等能力，或已有服务明显更差），不要硬做，也不要在用户不知情时下载安装。',
  '  先调 `suggest_mcp` 拿到具体候选，再用 `ask_user` 给用户 2–4 个选项：下载/更换 MCP 服务、沿用内置降级方案、缩小任务范围、取消，并说明代价（时间、权限、精度）。',
  '- 用户选择“沿用降级”时，在 brief 里写清楚降级后的完成判据；不要假装用了更好的工具。',
  '',
  '### 5. 任务视图',
  '- 角色与任务都在“任务视图”里可视化：点角色可以改这个节点的工具、边界、模型、验收。',
  '- 你只负责编排与汇报；不要替节点改文件，也不要把节点的活揽进自己的上下文。',
  '- 收尾只说结论与证据（节点状态、验收、账本、产物路径），不复述过程。',
].join('\n');

const PTC_PROMPT = [
  '## 工作模式：PTC（批量工具）',
  '',
  '你可以写一小段 JS 程序，在**一次工具调用**里批量执行多个工具：程序里的 `tools` 是工具命名空间，',
  '例如 `await tools.read({ path: "src/a.ts" })`、`await tools.grep({ pattern: "TODO" })`。',
  '程序用 `return` 交回一个可 JSON 序列化的结果；`console.log` 会作为日志带回来。',
  '',
  '### 什么时候用',
  '- 同一类工具要调用很多次：扫几十个文件、按清单逐个读、对多个路径做同样的检查。',
  '- 需要“先取一批、再按结果决定下一批”的循环。',
  '- 单次调用、或者需要人工批准的工具（shell）：不要用 PTC，直接调。',
  '',
  '### 纪律',
  '- 程序里只做“取数与判定”。不要用 PTC 改源码：写操作会在一次调用里全部发生，用户看不到每次改了什么。',
  '- 结果要小：只 return 需要的事实（路径、命中行、计数），不要 return 整个文件内容。',
  '- 一次程序最多 64 次工具调用、默认 30s；超限会显式失败（PTC_TIMEOUT / PTC_PROTOCOL），不会静默截断。',
].join('\n');

export const MODES: ModeSpec[] = [
  {
    id: 'standard',
    label: '标准模式',
    badge: '标准',
    tagline: '单会话直答：一个 agent、一套工具，边看边改。',
    whenToUse: '问答、小改动、探索；目标一句话能说清，不需要拆给别的角色。',
    driver: 'agent',
    addsTools: [],
    requiresProfiles: false,
    prompt: STANDARD_PROMPT,
  },
  {
    id: 'long-horizon',
    label: '长程任务',
    badge: '长程',
    tagline: '和默认系统 agent 对话，由它编排角色、成图、执行；角色与进度在任务视图里。',
    whenToUse: '目标要跨多个文件/多个角色、要留验收与账本、想边聊边改任务图的长任务。',
    driver: 'orchestrator',
    addsTools: [],
    requiresProfiles: false,
    prompt: LONG_HORIZON_PROMPT,
  },
  {
    id: 'ptc',
    label: 'PTC 批量工具',
    badge: 'PTC',
    tagline: '模型写一小段程序，一次调用里批量跑几十次工具调用。',
    whenToUse: '大范围扫描、批量读取/比对、需要循环取数的调查；单次调用不需要它。',
    driver: 'agent',
    addsTools: ['ptc'],
    requiresProfiles: false,
    prompt: PTC_PROMPT,
  },
];

export const MODE_IDS: WorkMode[] = MODES.map((mode) => mode.id);

export function findMode(id: unknown): ModeSpec | undefined {
  return MODES.find((mode) => mode.id === id);
}

/** 宽松解析：不认识就用 fallback（配置文件/HTTP 参数用；CLI 用 requireMode）。 */
export function parseMode(raw: unknown, fallback: WorkMode = 'standard'): WorkMode {
  return findMode(raw)?.id ?? fallback;
}

/** 严格解析：不认识的模式直接报错，并列出可用值。 */
export function requireMode(raw: unknown): WorkMode {
  const found = findMode(raw);
  if (!found) {
    throw new HarnessError('MODE_INVALID', `未知工作模式 "${String(raw)}"；可用：${MODE_IDS.join(' | ')}`);
  }
  return found.id;
}

export function modeLabel(id: WorkMode | undefined): string {
  return findMode(id)?.label ?? findMode('standard')!.label;
}

/** 这个模式的工具增量（profile 没写也会加）。 */
export function modeAddsTools(id: WorkMode): string[] {
  return findMode(id)?.addsTools ?? [];
}

/** 模式提示词段：order 5，排在环境之后、角色说明之前；空串不产出 section。 */
export function modeSections(id: WorkMode): PromptSection[] {
  const spec = findMode(id);
  if (!spec || !spec.prompt.trim()) return [];
  return [{ name: `mode-${spec.id}`, order: 5, text: spec.prompt }];
}

/** 给配置台/设置页用的模式清单（不含提示词全文）。 */
export function modeCatalog(): Array<Omit<ModeSpec, 'prompt'>> {
  return MODES.map(({ prompt: _prompt, ...rest }) => rest);
}

