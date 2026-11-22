/**
 * 系统提示词组装：有序 section 表 + 稳定内容。
 *
 * 纪律：这里只放**会话期间不变**的东西。时间、每轮变化的计数这类内容一旦写进来，
 * 整个前缀缓存每轮作废一次，长会话的成本会翻倍。
 */

export interface PromptSection {
  name: string;
  /** 小的排前面；同 order 按 name 排序，保证输出稳定 */
  order: number;
  text: string;
}

export interface PromptEnv {
  cwd: string;
  model: string;
  toolNames: string[];
  sessionCreatedAt: string;
  /** 探测到的项目环境（来自 probe，不是假设） */
  envText?: string;
  /** profile 上写的角色说明——配置台能编辑，就必须真的进提示词 */
  roleNotes?: string;
  /**
   * 工作模式带来的额外段落（见 config/modes.ts 的 modeSections）。
   * 由调用方算好传进来：内核不认识"模式"，只认识稳定前缀。
   */
  extraSections?: PromptSection[];
}

export function assemblePrompt(sections: PromptSection[]): string {
  return sections
    .filter((section) => section.text.trim().length > 0)
    .sort((a, b) => (a.order !== b.order ? a.order - b.order : a.name < b.name ? -1 : 1))
    .map((section) => section.text.trim())
    .join('\n\n');
}

export function buildSections(env: PromptEnv): PromptSection[] {
  return [
    {
      name: 'identity',
      order: -1000,
      text: [
        '你是 mini-harness 里的编码 agent，运行在用户本机的工作目录中。',
        '',
        '工作方式：',
        '- 先弄清楚再动手。不确定就先读文件、列目录、跑命令确认，不要凭空假设。',
        '- 找文件用 glob（支持 src/**/*.ts），找内容用 grep；不要靠猜路径一个个试。',
        '- 改文件用 read / write / edit 工具，不要用 shell 重定向或 sed 去改源码。',
        '- 多步任务开始前先用 todo_write 列清单，每完成一项就更新状态。',
        '- shell 每次执行都需要用户批准，非必要不要用；能用 read/grep/glob 解决就别动 shell。',
        '- 需要的事实去查，不要编；查不到就明确说不确定。',
        '- 有副作用的命令先说明意图再执行。',
        '',
        '回答风格：简洁、直接、先说结论。引用文件时给出相对路径和行号。',
      ].join('\n'),
    },
    {
      name: 'environment',
      order: 0,
      text: [
        '## 环境',
        `- 工作目录：${env.cwd}`,
        `- 模型：${env.model}`,
        `- 平台：${process.platform} (${process.arch})`,
        `- 会话开始时间：${env.sessionCreatedAt}`,
        `- 可用工具：${env.toolNames.join(', ')}`,
      ].join('\n'),
    },
    ...(env.envText
      ? [
          {
            name: 'project-environment',
            order: 20,
            text: env.envText,
          },
        ]
      : []),
    ...(env.extraSections ?? []),
    ...(env.roleNotes
      ? [
          {
            name: 'role-notes',
            order: 10,
            text: `## 你的角色说明\n${env.roleNotes}`,
          },
        ]
      : []),
    {
      name: 'rules',
      order: 100,
      text: [
        '## 约束',
        '- 文件操作只能落在工作目录内，越界会被拒绝。',
        '- shell 命令在会话开始时的工作目录下执行。',
        '- 不要伪造工具输出；工具失败就如实汇报失败原因。',
      ].join('\n'),
    },
  ];
}

export function buildSystemPrompt(env: PromptEnv): string {
  return assemblePrompt(buildSections(env));
}
