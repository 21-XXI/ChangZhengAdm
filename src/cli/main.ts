/**
 * CLI 入口：交互式 REPL + 一次性运行（-p）。
 *
 * 这一层只做四件事：装配依赖、渲染流、接审批通道、处理中断。不含任何 Agent 逻辑。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import type { Interface as ReadlineInterface } from 'node:readline';
import { Agent } from '../kernel/agent.ts';
import type { ApprovalHandler } from '../kernel/approvals.ts';
import { createApprovalHooks } from '../kernel/approvals.ts';
import { AllowlistStore, deriveAllowMatch } from '../kernel/allowlist.ts';
import { IndexStore } from '../kernel/indexdb.ts';
import { createLogger } from '../kernel/logging.ts';
import { Metrics } from '../kernel/metrics.ts';
import { createPermissionHooks } from '../kernel/permissions.ts';
import { readSessionSettings } from '../kernel/settings.ts';
import type { SessionSettings } from '../kernel/settings.ts';
import type { CompactionConfig, CompactResult } from '../kernel/compact.ts';
import { compactSession } from '../kernel/compact.ts';
import type { LlmAdapter, ToolCallBlock } from '../kernel/events.ts';
import { HarnessError } from '../kernel/ids.ts';
import { connectMcpServers, loadMcpConfig } from '../plugins/mcp/config.ts';
import type { McpConnection } from '../plugins/mcp/config.ts';
import type { McpToolInfo } from '../plugins/mcp/registry.ts';
import { buildSystemPrompt } from '../kernel/prompt/sections.ts';
import type { PromptSection } from '../kernel/prompt/sections.ts';
import { readProjectInstructions } from '../kernel/prompt/project.ts';
import { loadPricing } from '../kernel/pricing.ts';
import type { PricingTable } from '../kernel/pricing.ts';
import { mergeRuntimeModes } from '../kernel/mode-resolve.ts';
import { repairSession } from '../kernel/repair.ts';
import { SandboxManager } from '../plugins/core/sandbox/manager.ts';
import type { SandboxMode, SandboxPolicy } from '../plugins/core/sandbox/types.ts';
import { Session } from '../kernel/session.ts';
import { SessionStore } from '../kernel/store.ts';
import type { ToolDef } from '../kernel/tools/registry.ts';
import type { ToolResult } from '../kernel/tools/pipeline.ts';
import { ToolRegistry } from '../kernel/tools/registry.ts';
import { TokenMeter } from '../kernel/tokens.ts';
import { PluginHost } from '../kernel/plugin/host.ts';
import { emitPluginEvent } from '../kernel/plugin/context.ts';
import { loadPluginEntries, loadPluginManifests, loadPluginEntry } from '../kernel/plugin/manifest.ts';
import { validatePluginConfig } from '../kernel/plugin/schema.ts';
import type { WebServer, WebServerOptions } from '../plugins/web/server.ts';
import type { HarnessProfile } from '../plugins/core/presets/profile.ts';
import { buildTools } from '../plugins/core/presets/profile.ts';
import { assertSessionWorkspace, describeWorkspace, ensureWorkspace, workspaceFromEnv } from '../kernel/workspace.ts';
import type { SessionRunner } from '../kernel/runner.ts';
import { createPtcTool } from '../plugins/workflow/ptc/ptc.ts';
import { createOrchestrationTools } from '../plugins/workflow/orchestrator/orchestrate.ts';
import { createAskUserTool } from '../plugins/core/ask/ask.ts';
import { createSuggestMcpTool } from '../plugins/mcp/mcp-suggest.ts';
import type { ModeProgress } from '../plugins/workflow/modes/types.ts';
import type { AgentServices } from '../plugins/core/agents/index.ts';
import type { AgentRouterServices } from '../plugins/agent-router/index.ts';
import type { ToolBuild } from '../plugins/core/tools/index.ts';
import type { LlmCreateOptions } from '../plugins/core/llm/index.ts';
import type { ModeServices } from '../plugins/workflow/modes/index.ts';

const NATIVE_STANDARD_MODE = {
  id: 'standard',
  label: '标准模式',
  badge: '标准',
  tagline: '单会话直答：一个 agent、一套工具，边看边改。',
  whenToUse: '问答、小改动、探索；目标一句话能说清，不需要拆给别的角色。',
  driver: 'agent',
  addsTools: [],
  requiresProfiles: false,
  prompt: '',
};

const NATIVE_MODES = {
  list: () => [NATIVE_STANDARD_MODE],
  catalog: () => [NATIVE_STANDARD_MODE],
  label: (id?: string) => (id === 'standard' || !id ? '标准模式' : id),
  sections: () => [],
  parse: (raw?: string, fallback = 'standard') => (raw === 'standard' ? 'standard' : fallback),
} as unknown as ModeServices;
import { probeProject, renderProjectEnv } from '../plugins/core/environment/probe.ts';
import { executeGraph } from '../plugins/workflow/orchestrator/execute.ts';
import { buildBaselineGraph, compareRuns } from '../plugins/workflow/orchestrator/baseline.ts';
import { DEFAULT_TASKS, renderReport, runBench } from '../bench/run.ts';
import type { BenchTask } from '../bench/run.ts';
import { planGraph } from '../plugins/workflow/orchestrator/plan.ts';
import { RunStore } from '../plugins/workflow/orchestrator/store.ts';
import type { OrchestratorEvent, Run, TaskGraph } from '../plugins/workflow/orchestrator/types.ts';

interface Options {
  mock: boolean;
  prompt?: string;
  resume?: string;
  model: string;
  cwd: string;
  workspace?: string;
  mode: string;
  modeExplicit: boolean;
  maxSteps: number;
  denyExec: boolean;
  /** 允许归档学习调用模型（会消耗 token；等价于在 Web 记忆页批准） */
  memoryLearning: boolean;
  compaction: CompactionConfig;
  mcpConfig?: string;
  sandboxMode: SandboxMode;
  serve: boolean;
  port?: number;
  plan?: string;
  runGraph?: string;
  resumeRun?: string;
  baseline?: boolean;
  bench?: boolean;
  benchTasks?: string;
  benchBudget: number;
}

const SANDBOX_MODES: SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access'];

function printHelp(): void {
  console.log(`mini-harness M1

用法：
  node src/cli/main.ts [选项]

选项：
  --mock                    使用离线 mock 模型（不联网、不需要 key）
  -p, --print <文本>         一次性运行，跑完即退出（无头模式）
  --resume <id>             续跑一个已有会话
  --model <name>            模型名，默认取 HARNESS_MODEL
  --workspace <dir>         工作区目录（必须是已存在的目录；DSH 式显式指定）
                            默认取 HARNESS_WORKSPACE 或当前目录；读写边界、沙箱根、
                            会话与账本都钉在它上面
  --cwd <dir>               --workspace 的旧别名
  --mode <id>               工作模式：standard | long-horizon | ptc
                            standard=单会话直答；long-horizon=默认系统 agent 对话编排
                            （task_plan/task_run）；ptc=一段程序里批量调工具
  --max-steps <n>           单轮最大步数，默认 50
  --deny-exec               自动拒绝所有需要批准的操作（headless 下本来就是拒绝）
  --memory-model-learning   允许归档学习调用模型（会消耗 token；默认只用规则）
  --context-window <n>      上下文窗口大小，默认 64000
  --no-compact              关闭自动压缩
  --mcp <path>              MCP 服务配置文件（默认自动读 <cwd>/.harness/mcp.json）
  --sandbox <mode>          沙箱模式：read-only | workspace-write | danger-full-access
                            （默认 workspace-write；没有可用后端时 shell 会被拒绝）
  --serve                   启动本地 Web UI（浏览器打开），而不是 REPL
  --port <n>                Web UI 端口，默认自动分配
  --plan "<目标>"            计划器产出任务图，写到 .harness/<graph-id>.json
  --run <graph.json>        串行执行任务图（每节点带角色与验收，失败回灌重试）
  --resume-run <runId>      从 .harness/runs/<id>.json 断点续跑（已通过节点跳过）
  --baseline                跑完 --run 后再跑一次单 agent 基线并对照
  --bench                   多任务采样：编排 vs 基线，输出中位数与离散度
  --bench-tasks <file>      自定义任务集（{"tasks":[{"id","brief"}]}）
  --bench-budget <n>        每轮任务的总步数预算，默认 240（两个臂共用）
  -h, --help                显示帮助

环境变量：
  HARNESS_API_KEY / OPENAI_API_KEY   模型 API key
  HARNESS_BASE_URL                   OpenAI 兼容网关地址，默认 https://api.openai.com/v1
  HARNESS_MODEL                      模型名
  HARNESS_HOME                       会话存储目录，默认 <workspace>/.harness
  HARNESS_WORKSPACE                  工作区目录（--workspace 的环境变量写法）
  HARNESS_MODE                       工作模式（standard | long-horizon | ptc）
  HARNESS_CONTEXT_WINDOW             上下文窗口（默认 64000）
  HARNESS_COMPACT_RATIO              触发压缩的比例（默认 0.75）
  HARNESS_COMPACT=0                  关闭自动压缩
  HARNESS_SANDBOX                    沙箱模式（read-only | workspace-write | danger-full-access）
  HARNESS_WSL_DISTRO                 WSL 发行版名，默认用系统默认发行版
  HARNESS_TURN_CONTEXT=1             把每轮时间注入历史（默认关，会破坏前缀缓存）

交互命令：
  /exit  退出    /id  会话 id    /compact  手动压缩    /tokens  查看上下文压力`);
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    mock: false,
    model: process.env.HARNESS_MODEL ?? 'deepseek-flash',
    cwd: process.cwd(),
    workspace: workspaceFromEnv(),
    mode: process.env.HARNESS_MODE ?? 'standard',
    modeExplicit: false,
    maxSteps: 50,
    denyExec: false,
    memoryLearning: false,
    benchBudget: 240,
    sandboxMode: (process.env.HARNESS_SANDBOX as SandboxMode) ?? 'workspace-write',
    serve: false,
    compaction: {
      enabled: process.env.HARNESS_COMPACT !== '0',
      contextWindow: Number(process.env.HARNESS_CONTEXT_WINDOW ?? 64_000),
      thresholdRatio: Number(process.env.HARNESS_COMPACT_RATIO ?? 0.75),
      retainRatio: 0.16,
    },
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--mock':
        options.mock = true;
        break;
      case '-p':
      case '--print':
        options.prompt = argv[++i];
        break;
      case '--resume':
        options.resume = argv[++i];
        break;
      case '--model':
        options.model = argv[++i];
        break;
      case '--workspace':
      case '--cwd':
        // --cwd 是旧别名：两者都走工作区解析（realpath + 记录 + 归属校验）
        options.workspace = resolve(argv[++i]);
        break;
      case '--mode':
        options.mode = argv[++i];
        options.modeExplicit = true;
        break;
      case '--max-steps':
        options.maxSteps = Number(argv[++i]);
        break;
      case '--deny-exec':
        options.denyExec = true;
        break;
      case '--context-window':
        options.compaction.contextWindow = Number(argv[++i]);
        break;
      case '--no-compact':
        options.compaction.enabled = false;
        break;
      case '--mcp':
        options.mcpConfig = resolve(argv[++i]);
        break;
      case '--sandbox': {
        const mode = argv[++i] as SandboxMode;
        if (!SANDBOX_MODES.includes(mode)) {
          throw new Error(`--sandbox 只接受 ${SANDBOX_MODES.join(' | ')}`);
        }
        options.sandboxMode = mode;
        break;
      }
      case '--serve':
        options.serve = true;
        break;
      case '--port':
        options.port = Number(argv[++i]);
        break;
      case '--profile':
      case '--profile-id':
        // 兼容旧桌面壳：profile 已废弃，忽略参数值
        ++i;
        break;
      case '--plan':
        options.plan = argv[++i];
        break;
      case '--run':
        options.runGraph = argv[++i];
        break;
      case '--resume-run':
        options.resumeRun = argv[++i];
        break;
      case '--baseline':
        options.baseline = true;
        break;
      case '--bench':
        options.bench = true;
        break;
      case '--bench-tasks':
        options.benchTasks = resolve(argv[++i]);
        break;
      case '--bench-budget':
        options.benchBudget = Number(argv[++i]);
        break;
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数：${arg}（用 -h 看帮助）`);
    }
  }
  return options;
}

let llmFactory: ((options: LlmCreateOptions, profile?: HarnessProfile) => LlmAdapter) | null = null;
let externalFactory: ((profile: HarnessProfile) => LlmAdapter) | null = null;
let externalApproval: ((sandbox: string) => Promise<void>) | null = null;
let externalNetworkApproval: (() => Promise<void>) | null = null;

function createAdapter(options: Options, profile?: HarnessProfile): LlmAdapter {
  if (profile?.backend && profile.backend !== 'llm') {
    if (!externalFactory) throw new HarnessError('AGENT_BACKEND_NOT_FOUND', `外部 agent 后端未加载：${profile.backend}`);
    return externalFactory(profile);
  }
  if (!llmFactory) {
    throw new HarnessError('PLUGIN_MISSING', 'llm 插件未加载：无法创建模型适配器');
  }
  try {
    return llmFactory(options, profile);
  } catch (error) {
    if (error instanceof HarnessError && error.code === 'MISSING_API_KEY') {
      console.error(error.message);
      process.exit(2);
    }
    throw error;
  }
}

function previewArguments(raw: string): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length > 100 ? `${compact.slice(0, 100)}…` : compact;
}

interface ApprovalState {
  awaiting: boolean;
  resolveAnswer: ((answer: string) => void) | null;
}

/** 交互式审批：y = 本次允许，a = 总是允许（写白名单），其余 = 拒绝。 */
function createRlApproval(
  state: ApprovalState,
  rl: ReadlineInterface,
  onAlways?: (request: { tool: string; args: Record<string, unknown> }) => void,
): ApprovalHandler {
  return async (request) => {
    if (!process.stdin.isTTY) return 'unavailable';
    state.awaiting = true;
    const answer = await new Promise<string>((resolveAnswer) => {
      state.resolveAnswer = resolveAnswer;
      rl.question(`\n⚠ 需要批准 · ${request.displayReason}\n  [y=本次 / a=总是允许 / N=拒绝] `, resolveAnswer);
    });
    state.awaiting = false;
    state.resolveAnswer = null;
    const trimmed = answer.trim().toLowerCase();
    if (trimmed.startsWith('a') && onAlways) onAlways({ tool: request.tool, args: request.args });
    return trimmed.startsWith('y') || trimmed.startsWith('a') ? 'allowed-once' : 'rejected';
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  // 工作区是 DSH 式的显式选择：规范路径 + 稳定 id + 记录。
  // 后面所有路径（会话、账本、沙箱根、文件边界）都从它派生，不再各自读 cwd。
  const workspace = ensureWorkspace(options.workspace ?? options.cwd);
  options.cwd = workspace.path;

  // 插件宿主：根目录 plugins.json 内置，工作区 .harness/plugins.json 覆盖。
  const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const manifests = loadPluginManifests({ root: appRoot, workspace: options.cwd });
  const importErrors = new Map<string, string>();
  const pluginEntries = await loadPluginEntries(manifests, {
    root: appRoot,
    workspace: options.cwd,
    onError: (manifest, error) => {
      importErrors.set(manifest.id, error instanceof Error ? error.message : String(error));
    },
  });
  // 插件配置注入：记忆插件需要知道工作区（它的配置不是静态值）
  for (const entry of pluginEntries) {
    if (entry.manifest.id === 'memory') {
      entry.manifest.config = {
        ...(entry.manifest.config ?? {}),
        ...(options.memoryLearning ? { modelLearning: true } : {}),
        cwd: options.cwd,
        model: options.model,
        sandbox: options.sandboxMode,
      };
    }
    if (entry.manifest.id === 'agent-router') {
      entry.manifest.config = { ...(entry.manifest.config ?? {}), cwd: options.cwd };
    }
    if (entry.manifest.id === 'external-console') {
      entry.manifest.config = { ...(entry.manifest.config ?? {}), cwd: options.cwd };
    }
  }
  const logger = createLogger({ file: join(options.cwd, '.harness', 'logs', 'harness.jsonl') });
  const metrics = new Metrics();

  const pluginHost = new PluginHost({
    plugins: pluginEntries,
    continueOnError: true,
    reload: (manifest) => loadPluginEntry(manifest, { root: appRoot, workspace: options.cwd, bustCache: true }),
    logger: (message) => {
      logger.info('plugin.log', { message });
      console.log(message);
    },
  });
  await pluginHost.load();
  /** 插件总线：会话/运行/审批事件只读转发，插件不得新增 session event type */
  const emitPlugin = (type: string, data: unknown): void => emitPluginEvent(pluginHost.state, type, data);
  /** 记忆插件能力（未启用时为空） */
  const memoryCapsule = pluginHost.service<(query: string, signature?: string) => string>('memory.capsule');
  const memoryTools = pluginHost.service<ToolDef[]>('memory.tools') ?? [];
  /** 门控策略在运行期的两个应用点（提示词段 / 各模式 agent 配置） */
  const memoryPolicySections = pluginHost.service<() => PromptSection[]>('memory.policy.sections');
  const memorySpecFor = pluginHost.service<(sessionId: string) => { policyId: string; explored: boolean; spec: { promptSections?: Array<{ name: string; text: string; order?: number }> } }>('memory.policy.specFor');
  const applyAgentFor = pluginHost.service<(sessionId: string, mode: string, profile: HarnessProfile) => HarnessProfile>('memory.policy.applyAgentFor');
  const pluginStatus = () => [
    ...[...importErrors.entries()].map(([id, error]) => ({ id, state: 'failed' as const, error })),
    ...pluginHost.status(),
  ];
  process.on('exit', () => { void pluginHost.dispose(); });

  const agentServices = pluginHost.service<AgentServices>('agents');
  const agentRouter = pluginHost.service<AgentRouterServices>('agentRouter');
  const toolsBuild = pluginHost.service<ToolBuild>('tools.build');
  const llmCreate = pluginHost.service<(options: LlmCreateOptions, profile?: HarnessProfile) => LlmAdapter>('llm.create');
  const sandboxCreate = pluginHost.service<() => SandboxManager>('sandbox.create');
  const modes = pluginHost.service<ModeServices>('modes') ?? NATIVE_MODES;
  const webCreate = pluginHost.service<(options: WebServerOptions) => WebServer>('web.createServer');
  const registeredModes = [...pluginHost.state.modes.values()];
  const availableModeSpecs = [NATIVE_STANDARD_MODE, ...registeredModes];
  const availableModeIds = new Set(availableModeSpecs.map((mode) => mode.id));
  // 插件注册的模式以前只进了 catalog，label/prompt/addsTools 没接上；这里统一成运行时视图
  const modeViews = mergeRuntimeModes(modes.list(), registeredModes);
  const modeViewById = new Map(modeViews.map((view) => [view.id, view]));
  const modeLabelFor = (id?: string): string => (id ? modeViewById.get(id)?.label : undefined) ?? modes.label(id);
  const modeSectionsFor = (id: string): PromptSection[] => {
    const view = modeViewById.get(id);
    if (view && view.prompt.trim()) return [{ name: `mode-${id}`, order: 5, text: view.prompt }];
    return modes.sections(id);
  };
  if (!toolsBuild || !llmCreate || !sandboxCreate || !agentServices) {
    throw new HarnessError(
      'PLUGIN_MISSING',
      '基础插件缺失：需要 agents / tools / llm / sandbox（检查 plugins.json 或 .harness/plugins.json）',
    );
  }
  const agentStore = agentServices.open(options.cwd, options.model);
  if (agentRouter) {
    externalFactory = (profile) => agentRouter.adapter(
      options.cwd,
      profile.backend ?? 'llm',
      profile.sandbox ?? 'read-only',
      async (sandbox) => {
        if (sandbox === 'read-only' || profile.externalApproved) return;
        if (externalApproval) await externalApproval(sandbox);
        else throw new HarnessError('EXTERNAL_AGENT_DENIED', '外部 agent 未获准写工作区：请在 Agent 页勾选允许');
      },
      async () => {
        if (profile.externalNetworkApproved) return;
        if (externalNetworkApproval) await externalNetworkApproval();
        else throw new HarnessError('EXTERNAL_AGENT_DENIED', '外部 agent 需要宿主网络：交互模式会逐次审批；非交互请开启外部 agent 联网');
      },
    );
  }
  const runExternal = agentRouter
    ? async (opts: { backend: string; prompt: string; cwd: string; sandbox: string; signal: AbortSignal }) => {
        const router = agentRouter.open(options.cwd);
        const backend = router.backendsConfig()[opts.backend];
        if (backend?.network === 'host') {
          if (process.env.HARNESS_EXTERNAL_NETWORK_APPROVED === '1') {
            // 非交互场景的显式预授权
          } else if (externalNetworkApproval) {
            await externalNetworkApproval();
          } else {
            throw new HarnessError(
              'EXTERNAL_AGENT_DENIED',
              '外部 agent 需要宿主网络：交互模式会逐次审批；非交互设置 HARNESS_EXTERNAL_NETWORK_APPROVED=1',
            );
          }
        }
        return router.run(opts);
      }
    : undefined;
  if (!availableModeIds.has(options.mode)) {
    throw new HarnessError('MODE_UNKNOWN', `模式插件未提供：${options.mode}`);
  }
  const modeRuntime = {
    catalog: () => availableModeSpecs,
    label: (mode?: string) => modeLabelFor(mode),
    sections: (mode: string) => modeSectionsFor(mode),
    parse: (raw?: string, fallback = 'standard') => (raw && availableModeIds.has(raw) ? raw : fallback),
    require: (raw: string) => {
      if (!availableModeIds.has(raw)) throw new HarnessError('MODE_UNKNOWN', `模式插件未提供：${raw}`);
      return raw;
    },
  };
  llmFactory = llmCreate;

  const home = process.env.HARNESS_HOME ? resolve(process.env.HARNESS_HOME) : join(options.cwd, '.harness');
  // 索引是可重建的派生层：memory 插件已经开了一个连接就复用，否则自己开
  const index = pluginHost.service<IndexStore>('memory.index')
    ?? new IndexStore(join(options.cwd, '.harness', 'index.sqlite'));
  const store = new SessionStore(join(home, 'sessions'), { index });
  // 旧会话没有索引记录时，从 JSONL 重建一次
  if (index.sessionCount() === 0) {
    for (const meta of store.list()) {
      try {
        const { events } = store.read(meta.id);
        const firstUser = events.find((event) => event.type === 'user/message');
        const rawTitle = firstUser?.data?.content;
        const title = typeof rawTitle === 'string' ? rawTitle.replace(/\s+/g, ' ').trim().slice(0, 40) : undefined;
        index.upsertSession(meta, { title, events: events.length, lastSeq: events[events.length - 1]?.seq });
      } catch {
        // 坏会话跳过，不能因为索引拖垮启动
      }
    }
  }
  const session = options.resume
    ? Session.open(store, options.resume)
    : Session.create(store, {
        cwd: options.cwd,
        model: options.model,
        workspaceId: workspace.id,
        mode: options.mode,
      });

  if (options.resume) {
    assertSessionWorkspace(session.meta, workspace);
    const recordedMode = session.meta.mode;
    if (options.modeExplicit && recordedMode && recordedMode !== options.mode) {
      throw new HarnessError(
        'MODE_MISMATCH',
        `会话 ${session.id} 是 ${modeLabelFor(recordedMode)}；换模式请新建会话（或去掉 --mode 沿用原模式）`,
      );
    }
    options.mode = modes.parse(recordedMode, options.mode);
  }

  console.log(`工作区：${describeWorkspace(workspace)}`);
  console.log(`模式：${modeLabelFor(options.mode)}（${options.mode}）`);

  // 续跑前先修中断痕迹：未配对工具调用会让下一次请求直接 400
  if (options.resume) {
    const report = repairSession(session);
    if (report.repaired) {
      console.log(`[恢复会话] 补了 ${report.actions.length} 处中断痕迹：${report.actions.map((action) => action.kind).join(', ')}`);
    }
  }

  // profile 已删除：每模式 agent 就是运行配置

  // 沙箱：先探测后端。挑不到不等于"裸跑"，而是"shell 会被拒绝"。
  const sandbox = sandboxCreate();
  const sandboxStatus = await sandbox.status();
  // 网络默认断网；HARNESS_SANDBOX_NETWORK=host 才共享宿主网络（会触发逐次审批）
  const extraReadRoots = (process.env.HARNESS_SANDBOX_READ_ROOTS ?? '').split(delimiter).filter(Boolean);
  const sandboxPolicy: SandboxPolicy = {
    mode: options.sandboxMode,
    workspaceRoot: options.cwd,
    network: process.env.HARNESS_SANDBOX_NETWORK === 'host' ? 'host' : 'none',
    ...(extraReadRoots.length > 0 ? { additionalReadRoots: extraReadRoots } : {}),
  };
  // 只有 read/write/network 都被隔离才算“安全”；否则 shell 逐次审批
  const sandboxCaps = sandboxStatus.capabilities;
  const unsafeSandbox = !(sandboxCaps.read && sandboxCaps.write && sandboxCaps.network);
  const sandboxWarning = options.sandboxMode === 'danger-full-access'
    ? 'danger-full-access：无隔离执行'
    : sandboxStatus.backend
      ? `沙箱隔离不完整（${sandboxStatus.backend}：read=${sandboxCaps.read} write=${sandboxCaps.write} net=${sandboxCaps.network}）`
      : `没有可用的沙箱后端（${sandboxStatus.reason}）`;
  const forceAskFor = (tool: string): string | null =>
    tool === 'shell' && unsafeSandbox ? `${sandboxWarning}；批准后将在无完整隔离下执行` : null;

  // 工具集按 profile 组装；但策略补丁不在这里合并 —— 灰度要求按会话选策略，
  // 所以 agent 配置补丁在会话创建时（profileFor）应用，工具表也按会话重建。
  const defaultProfile = agentStore.profile(options.mode);
  const systemAgent = agentStore.profile('long-horizon');

  /** 会话级 agent 配置：当前策略 + 该会话的灰度归属 */
  const profileFor = (sessionId: string, mode: string): HarnessProfile =>
    applyAgentFor ? applyAgentFor(sessionId, mode, agentStore.profile(mode)) : agentStore.profile(mode);
  const sandboxPolicyFor = (profile: HarnessProfile): SandboxPolicy => ({
    mode: profile.sandbox ?? options.sandboxMode,
    workspaceRoot: options.cwd,
  });

  const mcpRegistry = new ToolRegistry();

  /** 建一个会话的工具表：profile 工具 + 当前 MCP 工具 +（PTC 模式）ptc。 */
  const buildSessionRegistry = (mode: string, profile: HarnessProfile = defaultProfile): ToolRegistry => {
    const table = new ToolRegistry();
    const seen = new Set<string>();
    // 模式可以追加工具（例如 ptc）；ptc 由下面的特例处理，避免重复构造
    const modeTools = (modeViewById.get(mode)?.addsTools ?? []).filter((id) => id !== 'ptc') as HarnessProfile['tools']['include'];
    const toolProfile = modeTools.length
      ? { ...profile, tools: { include: [...new Set([...profile.tools.include, ...modeTools])] } }
      : profile;
    const profileTools = toolsBuild(toolProfile, { sandbox, sandboxPolicy: sandboxPolicyFor(toolProfile) });
    for (const tool of [...profileTools, ...mcpRegistry.list()]) {
      if (seen.has(tool.name)) continue; // MCP 与内置重名时内置优先
      seen.add(tool.name);
      table.register(tool);
    }
    for (const tool of memoryTools) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      table.register(tool);
    }
    if (mode === 'ptc' && !seen.has('ptc')) {
      table.register(createPtcTool({ getTools: () => table.list() }));
    }
    return table;
  };

  if (options.sandboxMode === 'danger-full-access') {
    console.log('沙箱：无隔离（danger-full-access，命令仍会逐次审批）');
  } else if (sandboxStatus.backend) {
    console.log(`沙箱：${sandboxStatus.backend}（world=${sandboxStatus.world}）· 模式 ${options.sandboxMode}`);
  } else {
    console.log(
      `沙箱：不可用（${sandboxStatus.reason}）· 模式 ${options.sandboxMode} → shell 会被拒绝；` +
        '可安装 WSL，或用 --sandbox danger-full-access 显式放弃隔离',
    );
  }
  if (unsafeSandbox) console.log(`沙箱警告：${sandboxWarning}；shell 逐次确认（审批白名单不生效）`);
  logger.info('startup', {
    cwd: options.cwd,
    mode: options.mode,
    model: options.model,
    sandbox: options.sandboxMode,
    backend: sandboxStatus.backend,
  });

  // MCP：默认读 <cwd>/.harness/mcp.json。配置坏了只警告，绝不阻塞启动。
  let disposeMcp: () => void = () => {};
  let mcpConnections: McpConnection[] = [];
  let mcpInfos: McpToolInfo[] = [];
  const mcpPath = options.mcpConfig ?? join(options.cwd, '.harness', 'mcp.json');
  if (existsSync(mcpPath)) {
    try {
      const mcpConfig = loadMcpConfig(mcpPath);
      const connected = await connectMcpServers(mcpConfig, mcpRegistry, (message) => console.log(message), {
        cwd: options.cwd,
      });
      mcpConnections = connected.connections;
      mcpInfos = connected.connections.flatMap((connection) => connection.registration?.infos ?? []);
      disposeMcp = connected.dispose;
    } catch (err) {
      console.log(`[mcp] 跳过：${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (options.mcpConfig !== undefined) {
    console.log(`[mcp] 配置文件不存在：${mcpPath}`);
  }
  process.on('exit', () => disposeMcp());

  // 环境事实：探测一次，注入系统提示词；不替模型决定用哪个工具
  const projectEnv = await probeProject({ cwd: options.cwd });
  const pricing: PricingTable = loadPricing(options.cwd);
  const budgetFor = (profile: HarnessProfile): { maxTokens?: number; maxCostUsd?: number } | undefined => {
    const budget = profile.budget;
    if (!budget || (budget.maxTokens === undefined && budget.maxCostUsd === undefined)) return undefined;
    return { maxTokens: budget.maxTokens, maxCostUsd: budget.maxCostUsd };
  };

  const toolNamesFor = (mode: string, profile: HarnessProfile): string[] => {
    if (mode === 'long-horizon') {
      return [
        ...buildTools(profile, { sandbox, sandboxPolicy: sandboxPolicyFor(profile) }).map((tool) => tool.name),
        ...mcpInfos.map((info) => info.name),
        ...memoryTools.map((tool) => tool.name),
        'ask_user',
        'suggest_mcp',
        'task_plan',
        'task_run',
        'task_status',
      ];
    }
    return buildSessionRegistry(mode, profile).list().map((tool) => tool.name);
  };

  // 系统提示词只在会话开始时写一次：它是稳定前缀，不能每轮重写。
  // 工作模式带来的段落也在这里一次性写进去（模式是会话属性，运行期不变）。
  const ensureSystemPrompt = (target: Session): void => {
    if (target.events.some((event) => event.type === 'system/message')) return;
    const mode = modes.parse(target.meta.mode, options.mode);
    // 会话级策略：灰度分流在这里发生（同一 sessionId 永远同一侧），并记录归属供归因
    const selected = memorySpecFor ? memorySpecFor(target.id) : null;
    // agent 配置补丁同样按会话应用：模型/工具/沙箱/压缩都能随灰度在线变化
    const profile = profileFor(target.id, mode);
    const model = profile.model?.model ?? target.meta.model ?? options.model;
    const policySections: PromptSection[] = selected
      ? (selected.spec.promptSections ?? []).map((section) => ({
          name: section.name,
          order: section.order ?? 90,
          text: section.text,
        }))
      : (memoryPolicySections?.() ?? []);
    // 项目约定：只在会话创建时读一次，进稳定前缀
    const projectInstructions = readProjectInstructions(options.cwd);
    target.append('system/message', {
      content: buildSystemPrompt({
        cwd: options.cwd,
        model,
        toolNames: toolNamesFor(mode, profile),
        sessionCreatedAt: target.meta.createdAt,
        envText: renderProjectEnv(projectEnv),
        // 默认 agent 不注入角色说明；角色由系统提示词/模式段定义
        extraSections: [
          ...modeSectionsFor(mode),
          ...(projectInstructions ? [{ name: 'project-instructions', order: 40, text: projectInstructions }] : []),
          ...policySections,
        ],
      }),
    });
    target.flush(true);
  };
  ensureSystemPrompt(session);
  // 记忆插件的事件来源之一：CLI/REPL 会话。Web 会话由 server 转发（同一份 payload）。
  session.subscribe((event) => {
    emitPlugin('session:event', {
      sessionId: session.id,
      mode: session.meta.mode,
      model: session.meta.model,
      type: event.type,
      data: event.data,
    });
  });

  let atLineStart = true;
  const write = (text: string) => {
    process.stdout.write(text);
    atLineStart = text.endsWith('\n');
  };

  const llm = createAdapter(options, defaultProfile);
  const meter = new TokenMeter();

  const interactive = options.prompt === undefined && !options.serve && !options.plan && !options.runGraph && !options.resumeRun;
  const rl = interactive ? createInterface({ input: process.stdin, output: process.stdout, terminal: true }) : null;
  const approvalState: ApprovalState = { awaiting: false, resolveAnswer: null };
  const approvalsStore = new AllowlistStore(join(options.cwd, '.harness', 'approvals.json'));

  const hooks = createApprovalHooks({
    policy: options.denyExec ? 'deny' : 'ask',
    allowlist: approvalsStore,
    forceAskFor,
    handler: rl
      ? createRlApproval(approvalState, rl, (request) => {
          const match = deriveAllowMatch(request.tool, request.args);
          if (!match) return;
          try {
            approvalsStore.add({ tool: request.tool, match, note: 'CLI 总是允许' });
            write(`  ✓ 已加入白名单：${request.tool} · ${match}\n`);
          } catch (error) {
            write(`  ✗ 白名单写入失败：${error instanceof Error ? error.message : String(error)}\n`);
          }
        })
      : undefined,
    onDecision: (request, outcome) => {
      write(`  ${outcome === 'allowed-once' ? '✓ 已允许' : '✗ 已拒绝'}（本次）\n`);
      emitPlugin('approval:decision', {
        sessionId: session.id,
        callId: request.callId,
        tool: request.tool,
        outcome,
      });
    },
  });

  externalApproval = async (sandbox) => {
    if (!hooks.preExecute) {
      throw new HarnessError('APPROVAL_UNAVAILABLE', '当前运行没有审批通道，无法启动外部 agent');
    }
    const decision = await hooks.preExecute(
      { callId: `external_${Date.now()}`, name: 'external_agent', arguments: JSON.stringify({ sandbox }) },
      { name: 'external_agent', requiresApproval: true } as any,
    );
    if (decision.kind !== 'allow') throw new HarnessError('EXTERNAL_AGENT_DENIED', `外部 agent 未获批准：${decision.kind === 'deny' ? decision.reason : '需要审批'}`);
  };

  externalNetworkApproval = async () => {
    if (!hooks.preExecute) {
      throw new HarnessError('APPROVAL_UNAVAILABLE', '当前运行没有审批通道，无法启动外部 agent');
    }
    const decision = await hooks.preExecute(
      { callId: `external_net_${Date.now()}`, name: 'external_agent_network', arguments: JSON.stringify({ network: 'host' }) },
      { name: 'external_agent_network', requiresApproval: true } as any,
    );
    if (decision.kind !== 'allow') {
      throw new HarnessError('EXTERNAL_AGENT_DENIED', `外部 agent 网络未获批准：${decision.kind === 'deny' ? decision.reason : '需要审批'}`);
    }
  };

  const printProgress = (progress: ModeProgress): void => {
    write(`${atLineStart ? '' : '\n'}[${progress.phase}] ${progress.text}\n`);
  };

  interface RunnerUi {
    onText: (delta: string) => void;
    onReasoning?: (delta: string) => void;
    onToolStart: (call: ToolCallBlock) => void;
    onToolResult: (result: ToolResult) => void;
    onCompact: (result: CompactResult) => void;
    onModeEvent?: (progress: ModeProgress) => void;
    askUser?: (request: { question: string; header?: string; options?: Array<{ label: string; description?: string }>; multiSelect?: boolean }) => Promise<{ answer?: string; selected?: string[]; skipped?: boolean }>;
    hooks: ReturnType<typeof createApprovalHooks>;
  }

  /**
   * 按会话自己的模式建执行器：标准/PTC 是单会话 Agent，长程任务是编排器。
   * 工具表也在这里按模式定：PTC 模式多一个 ptc 工具，其它模式不多给。
   */
  const createRunner = (targetSession: Session, ui: RunnerUi, settings: SessionSettings = readSessionSettings(targetSession)): SessionRunner => {
    const mode = modes.parse(targetSession.meta.mode, options.mode);
    // 会话级配置：灰度策略在这里生效（模型/工具/沙箱/压缩/步数）
    const profile = profileFor(targetSession.id, mode);
    const sessionModel = profile.model?.model ?? targetSession.meta.model ?? options.model;
    const sessionSandboxPolicy = sandboxPolicyFor(profile);
    const sessionCompaction = profile.compaction ? { ...options.compaction, ...profile.compaction } : options.compaction;
    // 权限模式包在审批外面：只读直接拒绝，完全访问自动放行，工作区可写走审批
    const permissionHooks = createPermissionHooks(ui.hooks, () => settings.permission);
    const askTool = createAskUserTool(async (request) => {
      if (!ui.askUser) {
        throw new HarnessError('ASK_UNAVAILABLE', '当前运行没有用户提问通道');
      }
      return ui.askUser(request);
    });
    if (mode === 'long-horizon') {
      // 长程任务 = 默认系统 agent 对话：普通 Agent 循环 + 三个编排工具。
      // 角色用内建默认角色，不需要用户先配 profile。
      const registry = new ToolRegistry();
      for (const tool of buildTools(profile, { sandbox, sandboxPolicy: sessionSandboxPolicy })) registry.register(tool);
      // 配置里连上的 MCP 工具对系统 agent 自动启用：不用先改 profile
      for (const tool of mcpRegistry.list()) {
        if (!registry.list().some((item) => item.name === tool.name)) registry.register(tool);
      }
      for (const tool of memoryTools) {
        if (!registry.list().some((item) => item.name === tool.name)) registry.register(tool);
      }
      registry.register(askTool);
      registry.register(createSuggestMcpTool(() => mcpConnections.map((connection) => connection.server)));
      for (const tool of createOrchestrationTools({
        session: targetSession,
        workspace: options.cwd,
        store,
        agent: () => profile,
        llm: createAdapter(options, profile),
        model: sessionModel,
        env: projectEnv,
        envText: renderProjectEnv(projectEnv),
        createAdapter: (target) => createAdapter(options, target),
        makeTools: (target) => buildTools(target, { sandbox, sandboxPolicy: sessionSandboxPolicy }),
        // 节点里的 shell 走会话审批（DSH 式弹窗/终端 y-N）；无审批通道时自然拒绝
        hooks: permissionHooks,
        reasoningEffort: settings.reasoningEffort,
        getReasoningEffort: () => settings.reasoningEffort,
        mcpTools: mcpInfos,
        mcpToolDefs: (names) => mcpRegistry.list().filter((tool) => names.includes(tool.name)),
        runStore: new RunStore(join(options.cwd, '.harness', 'runs')),
      })) {
        registry.register(tool);
      }
      return new Agent({
        session: targetSession,
        registry,
        llm: createAdapter(options, profile),
        model: sessionModel,
        maxSteps: profile.budget?.maxSteps ?? 120,
        budget: budgetFor(profile),
        pricing,
        hooks: permissionHooks,
        getReasoningEffort: () => settings.reasoningEffort,
        meter: new TokenMeter(),
        compaction: sessionCompaction,
        onCompact: ui.onCompact,
        onText: ui.onText,
        onToolStart: ui.onToolStart,
        onToolResult: ui.onToolResult,
        onReasoning: ui.onReasoning,
        contextProvider: ({ userMessages }) => memoryCapsule?.(userMessages.join('\n')) || null,
      });
    }
    return new Agent({
      session: targetSession,
      registry: buildSessionRegistry(mode, profile),
      llm: createAdapter(options, profile),
      model: sessionModel,
      maxSteps: profile.budget?.maxSteps ?? options.maxSteps,
      budget: budgetFor(profile),
      pricing,
      hooks: permissionHooks,
      getReasoningEffort: () => settings.reasoningEffort,
      meter: new TokenMeter(),
      compaction: sessionCompaction,
      onCompact: ui.onCompact,
      onText: ui.onText,
      onToolStart: ui.onToolStart,
      onToolResult: ui.onToolResult,
      onReasoning: ui.onReasoning,
      contextProvider: ({ userMessages }) => memoryCapsule?.(userMessages.join('\n')) || null,
    });
  };

  const askUser = interactive && rl
    ? async (request: { question: string; header?: string; options?: Array<{ label: string; description?: string }> }) => {
        write(`\n❓ ${request.header ? `${request.header} · ` : ''}${request.question}\n`);
        for (const [index, option] of (request.options ?? []).entries()) {
          write(`  ${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}\n`);
        }
        const answer = await new Promise<string>((resolveAnswer) => {
          rl.question('回答（输入序号/文字，回车跳过）: ', resolveAnswer);
        });
        const trimmed = answer.trim();
        if (!trimmed) return { skipped: true };
        const picked = /^\d+$/.test(trimmed) ? request.options?.[Number(trimmed) - 1]?.label : undefined;
        return picked ? { selected: [picked] } : { answer: trimmed };
      }
    : undefined;

  const runner = createRunner(session, {
    hooks,
    askUser,
    onText: (delta) => write(delta),
    onToolStart: (call) => {
      write(`${atLineStart ? '' : '\n'}\n⚙ ${call.name} ${previewArguments(call.arguments)}\n`);
    },
    onToolResult: (result) => {
      const lines = result.content.split('\n').filter((line) => line.trim());
      const first = lines[0] ?? '';
      const more = lines.length > 1 ? ` …（共 ${lines.length} 行）` : '';
      write(`  ${result.isError ? '✗' : '✓'} ${first.slice(0, 140)}${more}\n`);
    },
    onCompact: (result) => {
      write(`\n[已压缩 seq ${result.fromSeq}–${result.toSeq}，摘要 ${result.summary?.length ?? 0} 字]\n`);
    },
    onModeEvent: printProgress,
  });

  if (options.plan || options.runGraph || options.bench || options.resumeRun) {
    const printEvent = (event: OrchestratorEvent): void => {
      switch (event.type) {
        case 'node-start':
          process.stdout.write(`\n▶ ${event.nodeId} · ${event.title} [${event.profile}]\n`);
          break;
        case 'node-text':
          process.stdout.write(event.delta);
          break;
        case 'node-tool':
          process.stdout.write(`\n  ⚙ ${event.name}${event.isError ? ' ✗' : ''}\n`);
          break;
        case 'acceptance':
          process.stdout.write(`\n  ${event.passed ? '✓ 验收通过' : '✗ 验收未通过'}\n`);
          break;
        case 'retry':
          process.stdout.write(`  ↻ 第 ${event.attempt} 次修复（${event.reason}）\n`);
          break;
        case 'node-end':
          process.stdout.write(
            `\n  → ${event.status} · in ${event.ledger.inputTokens} / out ${event.ledger.outputTokens}` +
              ` · steps ${event.ledger.steps} · retries ${event.ledger.retries}\n`,
          );
          break;
        case 'run-end':
          break;
        default:
          break;
      }
    };

    // 自动化运行不批准 shell：验证靠脚本（acceptance），不靠 agent 自己跑命令
    const orchestratorHooks = createApprovalHooks({ policy: 'deny' });

    if (options.bench) {
      const tasks: BenchTask[] = options.benchTasks
        ? (JSON.parse(readFileSync(options.benchTasks, 'utf8')) as { tasks: BenchTask[] }).tasks
        : DEFAULT_TASKS;

      const runStore = new RunStore(join(options.cwd, '.harness', 'runs'));
      const benchProfile = defaultProfile;
      console.log(
        `[bench] agent：${benchProfile.id}；验收已跳过（当前环境无法执行脚本）；` +
          '每节点步数上限放宽到 60（测 token 经济性，不测预算策略）',
      );

      let counter = 0;
      const report = await runBench(tasks, {
        baselineProfileId: benchProfile.id,
        totalStepBudget: options.benchBudget,
        notes: [
          `agent：${benchProfile.id}`,
          '验收已跳过：当前环境无法执行脚本，因此没有"完成判据"；本报告的 token 数衡量的是"探索成本"，不是"完成成本"',
        ],
        transformGraph: (graph) => ({
          ...graph,
          nodes: graph.nodes.map((node) => ({
            ...node,
            acceptance: undefined,
            role: node.role ?? {
              name: node.profile ?? node.title,
              tools: benchProfile.tools.include,
              scope: benchProfile.scope,
              sandbox: benchProfile.sandbox,
            },
          })),
        }),
        plan: async (brief) => {
          const planned = await planGraph({
            brief,
            llm,
            model: options.model,
            agent: benchProfile,
            env: projectEnv,
            signal: new AbortController().signal,
          });
          return planned.graph;
        },
        execute: (graph, kind, execOptions) =>
          executeGraph(graph, {
            workspace: options.cwd,
            store,
            agent: benchProfile,
            runExternal,
            pricing,
            createAdapter: (target) => createAdapter(options, target),
            makeTools: (target) => buildTools(target, { sandbox, sandboxPolicy }),
            mcpTools: mcpInfos,
            mcpToolDefs: (names) => mcpRegistry.list().filter((tool) => names.includes(tool.name)),
            envText: renderProjectEnv(projectEnv),
            hooks: orchestratorHooks,
            maxRetries: 1,
            maxStepsPerNode: execOptions.maxStepsPerNode,
            runId: `${kind === 'baseline' ? 'base' : 'run'}_${Date.now().toString(36)}_${counter++}`,
            kind,
            onRunUpdate: (current) => runStore.save(current),
          }),
        onProgress: (message) => console.log(message),
      });

      const dir = join(options.cwd, '.harness', 'bench');
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `bench_${Date.now().toString(36)}.json`);
      writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`\n${renderReport(report)}`);
      console.log(`\n报告已保存：${file}`);
      return;
    }

    if (options.plan) {
      const planned = await planGraph({
        brief: options.plan,
        llm,
        model: options.model,
        agent: systemAgent,
        env: projectEnv,
        signal: new AbortController().signal,
      });
      mkdirSync(join(options.cwd, '.harness'), { recursive: true });
      const file = join(options.cwd, '.harness', `${planned.graph.id}.json`);
      writeFileSync(file, `${JSON.stringify(planned.graph, null, 2)}\n`, 'utf8');
      console.log(`任务图已生成：${file}\n`);
      for (const node of planned.graph.nodes) {
        const acceptance = node.acceptance?.length ? ` · 验收 ${node.acceptance.length} 项` : '';
        console.log(`- ${node.id} [${node.profile}] ${node.title}${acceptance}`);
      }
      return;
    }

    const runStore = new RunStore(join(options.cwd, '.harness', 'runs'));
    let graph: TaskGraph;
    let resume: Run | undefined;
    if (options.resumeRun) {
      const existing = runStore.get(options.resumeRun);
      if (!existing) {
        throw new HarnessError('RUN_NOT_FOUND', `找不到运行记录：${options.resumeRun}（.harness/runs/）`);
      }
      if (!existing.graph) {
        throw new HarnessError('RUN_NO_GRAPH', `运行记录没有任务图，无法续跑：${options.resumeRun}`);
      }
      graph = existing.graph;
      resume = existing;
      console.log(`\n续跑 ${existing.id}：${existing.nodes.filter((node) => node.status === 'passed').length}/${existing.nodes.length} 节点已完成`);
    } else {
      graph = JSON.parse(readFileSync(resolve(options.runGraph as string), 'utf8')) as TaskGraph;
    }
    const run = await executeGraph(graph, {
      workspace: options.cwd,
      store,
      agent: systemAgent,
      runExternal,
      pricing,
      createAdapter: (target) => createAdapter(options, target),
      makeTools: (target) => buildTools(target, { sandbox, sandboxPolicy }),
      mcpTools: mcpInfos,
      mcpToolDefs: (names) => mcpRegistry.list().filter((tool) => names.includes(tool.name)),
      envText: renderProjectEnv(projectEnv),
      hooks: orchestratorHooks,
      maxRetries: 1,
      ...(resume ? { resume, runId: resume.id, kind: resume.kind } : {}),
      onEvent: printEvent,
      onRunUpdate: (current) => runStore.save(current),
    });
    emitPlugin('run:end', { run });
    const passed = run.nodes.filter((node) => node.status === 'passed').length;
    const unverified = run.nodes.filter((node) => node.status === 'unverified').length;
    const failed = run.nodes.filter((node) => node.status === 'failed').length;
    const blocked = run.nodes.filter((node) => node.status === 'blocked').length;
    console.log(
      `\n结果：${run.status} · 通过 ${passed} · 未设验收 ${unverified} · 失败 ${failed} · 阻塞 ${blocked}` +
        `\n账本：in ${run.ledger.inputTokens} / out ${run.ledger.outputTokens}` +
        ` · steps ${run.ledger.steps} · retries ${run.ledger.retries}`,
    );
    for (const node of run.nodes) {
      if (node.error) console.log(`  ✗ ${node.nodeId}：${node.error}`);
    }
    console.log(`账本已保存：.harness/runs/${run.id}.json`);

    if (options.baseline) {
      const baseGraph = buildBaselineGraph(graph);
      console.log('\n—— 反事实基线：单 agent + 全量工具，同样继承验收项 ——');
      const baseRun = await executeGraph(baseGraph, {
        workspace: options.cwd,
        store,
        agent: systemAgent,
        runExternal,
        pricing,
        createAdapter: (target) => createAdapter(options, target),
        makeTools: (target) => buildTools(target, { sandbox, sandboxPolicy }),
      mcpTools: mcpInfos,
      mcpToolDefs: (names) => mcpRegistry.list().filter((tool) => names.includes(tool.name)),
        envText: renderProjectEnv(projectEnv),
        hooks: orchestratorHooks,
        maxRetries: 1,
        runId: `base_${Date.now().toString(36)}`,
        kind: 'baseline',
        onEvent: printEvent,
        onRunUpdate: (current) => runStore.save(current),
      });
      emitPlugin('run:end', { run: baseRun });
      const comparison = compareRuns(run, baseRun);
      console.log('\n对照：');
      console.log(`  编排 ${comparison.orchestrated.id}：in ${comparison.orchestrated.inputTokens} / out ${comparison.orchestrated.outputTokens} · 重试 ${comparison.orchestrated.retries}`);
      console.log(`  基线 ${comparison.baseline.id}：in ${comparison.baseline.inputTokens} / out ${comparison.baseline.outputTokens} · 重试 ${comparison.baseline.retries}`);
      console.log(`  结论：${comparison.verdict}`);
    }
    if (run.status !== 'completed') process.exitCode = 1;
    return;
  }

  if (options.serve) {
    const runStore = new RunStore(join(options.cwd, '.harness', 'runs'));
    if (!webCreate) throw new HarnessError('PLUGIN_MISSING', 'web 插件未加载');
    // 本机页面通过注入的 token 访问 API；脚本可用 HARNESS_WEB_TOKEN 固定它
    const authToken = process.env.HARNESS_WEB_TOKEN || randomBytes(24).toString('hex');
    const server = webCreate({
      cwd: options.cwd,
      workspace,
      store,
      index,
      metrics,
      logger,
      authToken,
      model: options.model,
      defaultMode: options.mode,
      modeRuntime,
      agents: agentStore,
      pluginRoot: appRoot,
      pluginStatus,
      pluginEvents: emitPlugin,
      pluginRoutes: () => pluginHost.state.routes,
      commands: () => [...pluginHost.state.commands.values()].map((command) => ({ id: command.id, description: command.description })),
      runCommand: async (id, args) => {
        const command = pluginHost.state.commands.get(id);
        if (!command) throw new HarnessError('COMMAND_NOT_FOUND', `找不到插件命令：${id}`);
        await command.run(args);
      },
      reloadPlugins: (id) => pluginHost.reload(id),
      externalBackends: () => agentRouter?.list(options.cwd) ?? [],
      testProvider: async (provider, model) => {
        if (!llmFactory) throw new HarnessError('PLUGIN_MISSING', 'llm 插件未加载');
        const testProfile = {
          ...systemAgent,
          backend: undefined,
          model: { ...systemAgent.model, provider, model },
        } as HarnessProfile;
        const adapter = llmFactory({ mock: options.mock, cwd: options.cwd }, testProfile);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        let text = '';
        try {
          for await (const chunk of adapter.stream({
            model,
            messages: [{ role: 'user', content: 'ping（只回复 pong）' }],
            maxTokens: 32,
            signal: controller.signal,
          })) {
            if (chunk.kind === 'text') text += chunk.delta;
            if (chunk.kind === 'finish' && chunk.reason === 'error') {
              throw new HarnessError(chunk.error?.code ?? 'PROVIDER_TEST_FAILED', chunk.error?.message ?? '连接失败');
            }
            if (chunk.kind === 'finish' && chunk.reason === 'aborted') throw new HarnessError('PROVIDER_TEST_TIMEOUT', '连接测试超时');
          }
        } finally {
          clearTimeout(timer);
        }
        return text.slice(0, 200) || '(空响应)';
      },
      updatePluginConfig: async (id, config) => {
        const entry = pluginEntries.find((item) => item.manifest.id === id);
        if (!entry) throw new HarnessError('PLUGIN_NOT_FOUND', `找不到插件：${id}`);
        const validated = validatePluginConfig(entry.manifest.configSchema, config);
        const configPath = join(options.cwd, '.harness', 'plugins.json');
        let raw: { version?: number; plugins?: Array<Record<string, unknown>> } = { version: 1, plugins: [] };
        try {
          raw = JSON.parse(readFileSync(configPath, 'utf8')) as typeof raw;
        } catch {
          // 没有就新建
        }
        const plugins = Array.isArray(raw.plugins) ? raw.plugins : [];
        const existing = plugins.find((plugin) => plugin.id === id);
        if (existing) {
          existing.config = { ...((existing.config as Record<string, unknown> | undefined) ?? {}), ...validated };
        } else {
          plugins.push({ id, config: validated });
        }
        mkdirSync(dirname(configPath), { recursive: true });
        writeFileSync(configPath, `${JSON.stringify({ version: raw.version ?? 1, plugins }, null, 2)}\n`, 'utf8');

        entry.manifest.config = { ...(entry.manifest.config ?? {}), ...validated };
        const results = await pluginHost.reload(id);
        const failure = results.find((result) => result.state === 'failed');
        if (failure) throw new HarnessError('PLUGIN_RELOAD_FAILED', failure.error ?? '插件配置生效失败');
      },
      agentBackends: () => agentRouter?.list(options.cwd) ?? [],
      approvalPolicy: options.denyExec ? 'deny' : 'ask',
      forceAskFor,
      port: options.port,
      runStore,
      mcpTools: () => mcpInfos,
      planBrief: async (brief) => {
        const planned = await planGraph({
          brief,
          llm,
          model: options.model,
          agent: systemAgent,
          env: projectEnv,
          signal: new AbortController().signal,
        });
        return planned.graph;
      },
      runGraph: (graph, onEvent, runId, kind) => {
        return executeGraph(graph, {
          workspace: options.cwd,
          store,
          agent: systemAgent,
          runExternal,
          pricing,
          createAdapter: (target) => createAdapter(options, target),
          makeTools: (target) => buildTools(target, { sandbox, sandboxPolicy }),
      mcpTools: mcpInfos,
      mcpToolDefs: (names) => mcpRegistry.list().filter((tool) => names.includes(tool.name)),
          envText: renderProjectEnv(projectEnv),
          hooks: createApprovalHooks({ policy: 'deny' }),
          maxRetries: 1,
          runId,
          kind,
          onEvent,
          onRunUpdate: (current) => runStore.save(current),
        });
      },
      runtimeFactory: (targetSession, ui, settings) => {
        ensureSystemPrompt(targetSession);
        return createRunner(targetSession, {
          hooks: ui.hooks,
          askUser: ui.askUser,
          onText: ui.onText,
          onReasoning: ui.onReasoning,
          onToolStart: ui.onToolStart,
          onToolResult: ui.onToolResult,
          onCompact: ui.onCompact,
          onModeEvent: ui.onModeEvent,
        }, settings);
      },
    });

    const { url } = await server.listen();
    console.log(`Web UI: ${url}`);
    logger.info('web.listen', { url });
    console.log('按 Ctrl+C 退出（只监听 127.0.0.1）');
    process.on('SIGINT', () => {
      void server.close().then(() => process.exit(0));
    });
    process.on('SIGTERM', () => {
      void server.close().then(() => process.exit(0));
    });
    return;
  }

  if (!interactive) {
    await runner.send(options.prompt as string);
    await runner.waitIdle();
    write('\n');
    disposeMcp();
    const reason = runner.lastTurn?.reason;
    if (reason && reason.kind === 'error') {
      console.error(`[turn 失败] ${reason.message}`);
      process.exitCode = 1;
    }
    return;
  }

  console.log(`mini-harness M1 · 会话 ${session.id}`);
  console.log(`模型 ${options.model}${options.mock ? '（mock）' : ''} · 工作区 ${options.cwd}`);
  console.log(
    `上下文窗口 ${options.compaction.contextWindow} · 自动压缩 ${options.compaction.enabled ? `开（${Math.round(options.compaction.thresholdRatio * 100)}%）` : '关'}`,
  );
  console.log('输入 /exit 退出 · /compact 手动压缩 · /tokens 看压力 · Ctrl+C 中断当前轮\n');
  process.stdout.write('› ');

  let chain = Promise.resolve();

  const handleLine = async (raw: string): Promise<void> => {
    // 审批问答期间，这一行是"y/N"的答案，不能再当成用户输入
    if (approvalState.awaiting) return;

    const text = raw.trim();
    if (text === '') {
      if (!runner.isRunning) process.stdout.write('› ');
      return;
    }
    if (text === '/exit' || text === '/quit') {
      rl?.close();
      return;
    }
    if (text === '/id') {
      console.log(session.id);
      process.stdout.write('› ');
      return;
    }
    if (text === '/compact') {
      chain = chain.then(async () => {
        process.stdout.write('\n压缩中…\n');
        try {
          const result = await compactSession({
            session,
            llm,
            model: options.model,
            tools: buildSessionRegistry(modes.parse(session.meta.mode, options.mode)).schemas(),
            retainRatio: options.compaction.retainRatio,
            signal: new AbortController().signal,
          });
          if (result.compacted) {
            meter.reset();
            console.log(`已压缩 seq ${result.fromSeq}–${result.toSeq}，摘要 ${result.summary?.length ?? 0} 字`);
          } else {
            console.log(`未压缩：${result.reason}`);
          }
        } catch (err) {
          console.log(`压缩失败：${err instanceof Error ? err.message : String(err)}`);
        }
        process.stdout.write('\n› ');
      });
      return;
    }
    if (text === '/tokens') {
      const messages = session.deriveMessages();
      const pressure = meter.pressure(
        messages,
        buildSessionRegistry(modes.parse(session.meta.mode, options.mode)).schemas(),
        options.compaction.contextWindow,
      );
      console.log(
        `估算 ${pressure.estimated} / ${options.compaction.contextWindow} tokens（${(pressure.ratio * 100).toFixed(1)}%，来源 ${pressure.source}）`,
      );
      process.stdout.write('› ');
      return;
    }
    if (text === '/help') {
      const pluginCommands = [...pluginHost.state.commands.values()].map((command) => `/${command.id}${command.description ? `(${command.description})` : ''}`);
      console.log(
        `/exit 退出 · /id 会话 id · /compact 手动压缩 · /tokens 上下文压力 · /reload [插件id] 热重载` +
          (pluginCommands.length ? ` · 插件命令 ${pluginCommands.join(' ')}` : '') +
          ' · 其余输入发给 agent',
      );
      process.stdout.write('› ');
      return;
    }
    if (text.startsWith('/')) {
      const [commandId, ...commandArgs] = text.slice(1).trim().split(/\s+/);
      if (commandId === 'reload') {
        try {
          const results = await pluginHost.reload(commandArgs[0]);
          for (const result of results) {
            console.log(`${result.state === 'loaded' ? '✓' : '✗'} ${result.id}${result.error ? `：${result.error}` : ''}`);
          }
        } catch (error) {
          console.log(`✗ ${error instanceof Error ? error.message : String(error)}`);
        }
        process.stdout.write('› ');
        return;
      }
      const command = pluginHost.state.commands.get(commandId);
      if (command) {
        try {
          await command.run(commandArgs);
        } catch (error) {
          console.log(`✗ ${error instanceof Error ? error.message : String(error)}`);
        }
        process.stdout.write('› ');
        return;
      }
    }

    if (runner.isRunning) {
      // 运行中插话：标准/PTC 进下一步；长程任务排队到下一轮
      void runner.steer(text).then(() => write('\n[已插入下一步]\n'));
      return;
    }

    chain = chain.then(async () => {
      await runner.send(text);
      await runner.waitIdle();
      const reason = runner.lastTurn?.reason;
      if (reason && reason.kind === 'aborted') write('\n⏹ 已中断\n');
      if (reason && reason.kind === 'error') write(`\n✗ ${reason.message}\n`);
      process.stdout.write('\n› ');
    });
  };

  rl?.on('line', handleLine);
  rl?.on('SIGINT', () => {
    if (approvalState.awaiting) {
      approvalState.resolveAnswer?.('n');
      return;
    }
    if (runner.isRunning) {
      runner.abort('user');
      process.stdout.write('\n⏹ 正在中断…（Ctrl+C 再按一次退出）\n');
    } else {
      rl?.close();
    }
  });
  rl?.on('close', () => {
    disposeMcp();
    console.log(`\n会话已保存：${session.id}（续跑：--resume ${session.id}）`);
    process.exit(0);
  });
}

main().catch((err: unknown) => {
  // HarnessError 是"用法/环境"问题：只报一句话，不拿栈吓人
  if (err instanceof HarnessError) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

