/**
 * 本地 Web UI 的服务端。
 *
 * 它只做三件事：把会话事件搬成 SSE、把浏览器动作搬回 Agent、在审批处做一个"挂起-等待-恢复"的桥。
 * 不碰内核，不重写循环 —— 这是事件溯源架构白送的好处：刷新页面能接着看历史。
 *
 * 只绑 127.0.0.1：这是一个能执行命令的 agent，不该默认暴露到局域网。
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ApprovalHandler, ApprovalOutcome, ApprovalPolicy, ApprovalRequest } from '../../kernel/approvals.ts';
import { createApprovalHooks } from '../../kernel/approvals.ts';
import { isPermissionMode, isReasoningEffort, readSessionSettings } from '../../kernel/settings.ts';
import type { SessionSettings } from '../../kernel/settings.ts';
import type { AskUserAnswer, AskUserRequest } from '../core/ask/ask.ts';
import type { CompactResult } from '../../kernel/compact.ts';
import type { ToolCallBlock } from '../../kernel/events.ts';
import type { SessionRunner } from '../../kernel/runner.ts';
import type { Session } from '../../kernel/session.ts';
import type { SessionStore } from '../../kernel/store.ts';
import type { Workspace } from '../../kernel/workspace.ts';
import { assertSessionWorkspace } from '../../kernel/workspace.ts';
import type { ToolHooks, ToolResult } from '../../kernel/tools/pipeline.ts';
import { Session } from '../../kernel/session.ts';
import { HarnessError } from '../../kernel/ids.ts';
import { toolCatalog } from '../core/presets/profile.ts';
import type { PromptSection } from '../../kernel/prompt/sections.ts';
import { AgentStore } from '../core/agents/store.ts';
import type { WorkMode } from '../workflow/modes/modes.ts';
import { modeCatalog, modeSections, parseMode, requireMode } from '../workflow/modes/modes.ts';
import type { PromptSection } from '../../kernel/prompt/sections.ts';
import type { ModeProgress } from '../workflow/modes/types.ts';
import type { McpToolInfo } from '../mcp/registry.ts';
import { MCP_SUGGESTIONS } from '../mcp/suggestions.ts';
import { loadTask, saveTask, updateTask } from '../workflow/orchestrator/tasks.ts';
import { mergePluginManifests, readPluginConfig } from '../../kernel/plugin/manifest.ts';
import { probeProject, renderProjectEnv } from '../core/environment/probe.ts';
import type { OrchestratorEvent, Run, TaskGraph } from '../workflow/orchestrator/types.ts';
import type { RunStore } from '../workflow/orchestrator/store.ts';
import { buildBaselineGraph } from '../workflow/orchestrator/baseline.ts';
import { validateTaskGraph } from '../workflow/orchestrator/plan.ts';

export interface UiCallbacks {
  onText: (delta: string) => void;
  onReasoning?: (delta: string) => void;
  onToolStart: (call: ToolCallBlock) => void;
  onToolResult: (result: ToolResult) => void;
  onCompact: (result: CompactResult) => void;
  /** 长程任务的阶段进度（只推 UI，不进模型历史） */
  onModeEvent?: (progress: ModeProgress) => void;
  /** 对齐提问：UI 弹询问框，用户回答后 resolve */
  askUser?: (request: AskUserRequest) => Promise<AskUserAnswer>;
  hooks: ToolHooks;
}

export type RuntimeFactory = (session: Session, ui: UiCallbacks, settings: SessionSettings) => SessionRunner;

/** 宿主注入的模式能力：只暴露当前启用的模式 */
export interface ModeRuntime {
  catalog: () => Array<Record<string, unknown> & { id: string }>;
  label: (mode?: string) => string;
  sections: (mode: string) => PromptSection[];
  parse: (raw?: string, fallback?: string) => string;
  require: (raw: string) => string;
}

export interface WebServerOptions {
  cwd: string;
  store: SessionStore;
  model: string;
  runtimeFactory: RuntimeFactory;
  /** 当前工作区记录：会话归属、界面徽章、API 都读它 */
  workspace?: Workspace;
  /** 新建会话的默认工作模式（UI 可以逐会话覆盖） */
  defaultMode?: WorkMode;
  approvalPolicy?: ApprovalPolicy;
  approvalTimeoutMs?: number;
  host?: string;
  port?: number;
  /** 可选：接上编排器后，运行视图才能启动任务图 */
  runGraph?: (graph: TaskGraph, onEvent: (event: OrchestratorEvent) => void, runId: string, kind?: 'orchestrated' | 'baseline') => Promise<Run>;
  /** 可选：账本落盘目录；有它，运行记录才能跨进程存活 */
  runStore?: RunStore;
  /** 跑基线时用哪个 profile（默认取编排图首节点的 profile） */
  baselineProfileId?: string;
  /** 可选：把 brief 变成任务图（任务图编辑器的"从目标生成"） */
  planBrief?: (brief: string) => Promise<TaskGraph>;
  /** 已知 profile id 列表，用于校验编辑器保存的图；传函数则每次重新取（配置台保存后立即可用） */
  knownProfiles?: string[] | (() => string[]);
  /** 已连接的 MCP 工具：配置卡片与角色按需启用都读它 */
  mcpTools?: () => McpToolInfo[];
  /** 当前启用的模式（缺省用内置 catalog） */
  modeRuntime?: ModeRuntime;
  /** 每模式 agent 配置；缺省从 cwd/.harness/agents.json 建 */
  agents?: AgentStore;
  /** 插件加载状态（含失败原因） */
  pluginStatus?: () => Array<{ id: string; state: string; error?: string }>;
  /** 可用外部 agent 后端 */
  agentBackends?: () => Array<{ id: string; command: string }>;
  /** 插件内置清单根目录（默认 cwd） */
  pluginRoot?: string;
  /** 插件工作区覆盖文件（默认 <cwd>/.harness/plugins.json） */
  pluginsConfigPath?: string;
  /** 启动时 --profile 指向的文件：配置台默认读写它，并据此判断保存后是否需要重启 */
  profilesFile?: string;
}

interface Runtime {
  session: Session;
  runner: SessionRunner;
  clients: Set<ServerResponse>;
  settings: SessionSettings;
  pendingApprovals: Map<string, (outcome: ApprovalOutcome) => void>;
  pendingQuestions: Map<string, (answer: AskUserAnswer) => void>;
  unsubscribe: () => void;
}

interface RunEntry {
  id: string;
  graph: TaskGraph;
  status: 'running' | 'completed' | 'failed';
  events: OrchestratorEvent[];
  clients: Set<ServerResponse>;
  run: Run | null;
  error?: string;
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json', headers: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, ...headers });
  res.end(text);
}

/** 壳与静态资源不缓存：改完一刷新就是新的，避免"白屏是因为缓存了旧脚本" */
const NO_STORE = { 'cache-control': 'no-store' };

function sse(res: ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HarnessError('INVALID_JSON', '请求体必须是 JSON 对象');
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof HarnessError) throw err;
    // 不能吞掉坏 JSON：否则会变成"text 不能为空"这种误导性 400
    throw new HarnessError('INVALID_JSON', `请求体不是合法 JSON：${text.slice(0, 200)}`);
  }
}

export class WebServer {
  private options: WebServerOptions;
  private runtimes = new Map<string, Runtime>();
  private runs = new Map<string, RunEntry>();
  private server = createServer((req, res) => void this.handle(req, res));
  private appHtml: string;
  private appJs: string;
  private uiCss: string;
  private renderersJs: string;
  private approvalPolicy: ApprovalPolicy;
  private approvalTimeoutMs: number;

  constructor(options: WebServerOptions) {
    this.options = options;
    this.approvalPolicy = options.approvalPolicy ?? 'ask';
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    this.appHtml = readFileSync(join(import.meta.dirname, 'app.html'), 'utf8');
    this.appJs = readFileSync(join(import.meta.dirname, 'app.js'), 'utf8');
    this.uiCss = readFileSync(join(import.meta.dirname, 'ui.css'), 'utf8');
    this.renderersJs = readFileSync(join(import.meta.dirname, 'renderers.js'), 'utf8');
  }

  async listen(): Promise<{ url: string; port: number }> {
    const host = this.options.host ?? '127.0.0.1';
    const port = this.options.port ?? 0;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => resolve());
    });
    const address = this.server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    return { url: `http://${host}:${actualPort}`, port: actualPort };
  }

  async close(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      runtime.unsubscribe();
      for (const client of runtime.clients) client.end();
      for (const resolve of runtime.pendingApprovals.values()) resolve('cancelled');
      runtime.pendingApprovals.clear();
      for (const resolve of runtime.pendingQuestions.values()) resolve({ skipped: true });
      runtime.pendingQuestions.clear();
    }
    this.runtimes.clear();
    for (const entry of this.runs.values()) {
      for (const client of entry.clients) client.end();
      entry.clients.clear();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /* ------------------------------ 路由 ------------------------------ */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);

    try {
      // 单页 AppFrame：四个视图共用一个壳，路由由前端处理
      if (
        req.method === 'GET' &&
        (url.pathname === '/' ||
          url.pathname === '/index.html' ||
          url.pathname === '/graph' ||
          url.pathname === '/graph.html' ||
          url.pathname === '/runs' ||
          url.pathname === '/runs.html' ||
          url.pathname === '/editor' ||
          url.pathname === '/editor.html' ||
          url.pathname === '/settings' ||
      url.pathname === '/plugins')
      ) {
        return send(res, 200, this.appHtml, 'text/html', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/app.js') {
        return send(res, 200, this.appJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/ui.css') {
        return send(res, 200, this.uiCss, 'text/css', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/renderers.js') {
        return send(res, 200, this.renderersJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/background.png') {
        // 桌面端走 adm-asset://；浏览器/预览从工作区或仓库 resource 里取同一张背景
        const candidates = [
          join(this.options.cwd, 'resource', 'background.png'),
          join(this.options.cwd, 'resource', 'backround.png'),
          join(this.options.cwd, '.harness', 'background.png'),
        ];
        const file = candidates.find((candidate) => existsSync(candidate));
        if (!file) return send(res, 404, { error: 'background not found' });
        res.writeHead(200, { 'content-type': 'image/jpeg', ...NO_STORE });
        res.end(readFileSync(file));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/graphs/plan') {
        return await this.planBriefRoute(req, res);
      }
      if (url.pathname === '/api/graphs') {
        if (req.method === 'GET') return this.getGraphs(url, res);
        if (req.method === 'PUT' || req.method === 'POST') return await this.putGraph(req, res);
      }

      if (req.method === 'GET' && url.pathname === '/api/ledger') {
        return send(res, 200, { summary: this.options.runStore?.aggregate() ?? null });
      }

      if (url.pathname === '/api/runs') {
        if (req.method === 'GET') return send(res, 200, { runs: this.listRuns() });
        if (req.method === 'POST') return await this.startRun(req, res);
      }

      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'runs' && parts[2] && parts[3] === 'stream') {
        return this.streamRun(parts[2], req, res);
      }

      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'runs' && parts[2] && parts[3] === 'baseline') {
        return this.startBaseline(parts[2], res);
      }

      if (req.method === 'GET' && url.pathname === '/api/tool-catalog') {
        return send(res, 200, { tools: toolCatalog(), mcp: this.options.mcpTools?.() ?? [], suggestions: MCP_SUGGESTIONS });
      }

      if (req.method === 'GET' && url.pathname === '/api/env') {
        const env = await probeProject({ cwd: this.options.cwd });
        return send(res, 200, { env, text: renderProjectEnv(env) });
      }

      if (req.method === 'GET' && url.pathname === '/api/agents') {
        const store = this.agentStore();
        return send(res, 200, { path: store.file, agents: store.list(), backends: this.options.agentBackends?.() ?? [] });
      }

      if (req.method === 'PUT' && url.pathname === '/api/agents') {
        const body = await readJson(req);
        if (typeof body.mode !== 'string' || !body.mode) return send(res, 400, { error: 'mode 不能为空' });
        try {
          const store = this.agentStore();
          const agent = store.save(body.mode, body.patch ?? {});
          return send(res, 200, { path: store.file, mode: body.mode, agent });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/modes') {
        const agents = Object.values(this.agentStore().list());
        return send(res, 200, {
          modes: this.options.modeRuntime?.catalog() ?? modeCatalog(),
          defaultMode: this.options.defaultMode ?? 'standard',
          // 模式列表来自 modeRuntime；agent 模型来自 agents.json
          profiles: [],
          defaultModel: this.options.model,
          models: [...new Set([this.options.model, ...agents.map((agent) => agent.model.model)].filter(Boolean))],
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/session-prefs') {
        return send(res, 200, this.readSessionPrefs());
      }
      if (req.method === 'PUT' && url.pathname === '/api/session-prefs') {
        const body = await readJson(req);
        this.writeSessionPrefs(body);
        return send(res, 200, this.readSessionPrefs());
      }

      if (req.method === 'GET' && url.pathname === '/api/plugins') {
        return this.listPlugins(res);
      }

      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'plugins' && parts[2] && parts[3] === 'entry') {
        return this.getPluginEntry(parts[2], res);
      }

      if (req.method === 'PUT' && parts[0] === 'api' && parts[1] === 'plugins' && parts[2] && parts[3] === 'entry') {
        return await this.putPluginEntry(parts[2], req, res);
      }

      if (req.method === 'POST' && url.pathname === '/api/plugins/create') {
        return await this.createPlugin(req, res);
      }

      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'plugins' && parts[2]) {
        return await this.togglePlugin(parts[2], req, res);
      }

      if (req.method === 'GET' && url.pathname === '/api/workspace') {
        return send(res, 200, {
          workspace: this.options.workspace ?? null,
          cwd: this.options.cwd,
          sessions: this.options.store.list().length,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return send(res, 200, { sessions: this.listSessions() });
      }

      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJson(req);
        let mode: string;
        try {
          mode = body.mode === undefined
            ? (this.options.defaultMode ?? 'standard')
            : (this.options.modeRuntime?.require(body.mode) ?? requireMode(body.mode));
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : '模式不可用' });
        }
        const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
        const runtime = this.ensureRuntime(this.createSession(mode, model));
        return send(res, 201, { id: runtime.session.id, mode, model: runtime.session.meta.model ?? null });
      }

      if (parts[0] === 'api' && parts[1] === 'sessions' && parts[2]) {
        const sessionId = parts[2];
        if (req.method === 'DELETE' && !parts[3]) {
          const runtime = this.runtimes.get(sessionId);
          if (runtime) {
            runtime.unsubscribe();
            for (const client of runtime.clients) client.end();
            this.runtimes.delete(sessionId);
          }
          const removed = this.options.store.delete(sessionId);
          return removed ? send(res, 200, { ok: true }) : send(res, 404, { error: '会话不存在' });
        }
        if (req.method === 'GET' && parts[3] === 'stream') {
          return this.stream(sessionId, req, res);
        }
        if (req.method === 'POST' && parts[3] === 'message') {
          return await this.handleMessage(sessionId, req, res);
        }
        if (req.method === 'POST' && parts[3] === 'approval' && parts[4]) {
          return await this.handleApproval(sessionId, parts[4], req, res);
        }
        if (req.method === 'POST' && parts[3] === 'settings') {
          return await this.handleSettings(sessionId, req, res);
        }
        if (req.method === 'POST' && parts[3] === 'question' && parts[4]) {
          return await this.handleQuestion(sessionId, parts[4], req, res);
        }
        if (parts[3] === 'task') {
          if (req.method === 'GET') {
            const task = loadTask(this.options.cwd, sessionId);
            return send(res, 200, { task });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            const graph = validateTaskGraph(body.graph, this.agentStore().profile('long-horizon'));
            const task = updateTask(this.options.cwd, sessionId, { graph })
              ?? saveTask(this.options.cwd, { sessionId, graph, status: 'planned' });
            return send(res, 200, { task });
          }
        }
      }

      send(res, 404, { error: 'not found' });
    } catch (err) {
      // 坏 JSON / 未知模式都是客户端问题，不要报成服务端 500
      if (err instanceof HarnessError && (err.code === 'INVALID_JSON' || err.code === 'MODE_INVALID')) {
        return send(res, 400, { error: err.message });
      }
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /* ------------------------------ profile 配置台 ------------------------------ */

  /** 工作区内的 .json 路径；带 path 时校验越界与扩展名 */
  private insideWorkspacePath(raw: string, what: string): string {
    const base = this.options.cwd;
    const target = resolve(base, raw);
    const rel = relative(base, target);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new HarnessError('PATH_OUTSIDE_WORKSPACE', `${what}必须位于工作区内：${raw}`);
    }
    if (!target.endsWith('.json')) {
      throw new HarnessError('INVALID_PATH', `${what}必须是 .json`);
    }
    return target;
  }

  /** 启动时 --profile 指向的文件（可以是工作区外，读取不设限） */
  private startupProfilePath(): string | null {
    const raw = this.options.profilesFile;
    if (!raw) return null;
    return resolve(this.options.cwd, raw);
  }

  /** 启动文件可写的位置：工作区外不写（边界就是边界），返回 null 表示不能写它 */
  private startupProfileWritable(): string | null {
    const startup = this.startupProfilePath();
    if (!startup) return null;
    const rel = relative(this.options.cwd, startup);
    if (rel.startsWith('..') || isAbsolute(rel)) return null;
    return startup;
  }

  /** 配置台的读路径：启动文件 → profiles.json → 仓库自带的示例（只读来源） */
  private profileReadPath(raw: string | null | undefined): string {
    if (raw) return this.insideWorkspacePath(raw, 'profile 文件');
    const startup = this.startupProfilePath();
    if (startup && existsSync(startup)) return startup;
    const own = join(this.options.cwd, 'profiles.json');
    if (existsSync(own)) return own;
    const example = join(this.options.cwd, 'profiles.example.json');
    return existsSync(example) ? example : own;
  }

  /** 配置台的写路径：启动文件；**永远不写示例文件**（启动文件是 *.example.json 时改写到 profiles.json） */
  private profileWritePath(raw: string | null | undefined): string {
    if (raw) return this.insideWorkspacePath(raw, 'profile 文件');
    const startup = this.startupProfileWritable();
    if (startup && !/\.example\.json$/i.test(startup)) return startup;
    return join(this.options.cwd, 'profiles.json');
  }

  /** 任务图的读/写路径；不带 path 时落到 .harness/ 下的新文件（以前会误用 profiles.json） */
  private graphPath(raw: string | null | undefined): string {
    if (raw) return this.insideWorkspacePath(raw, '任务图');
    return join(this.options.cwd, '.harness', `graph_${Date.now().toString(36)}.json`);
  }

  /** knownProfiles 支持传函数：配置台保存后，任务图编辑器立即认新 id */
  private knownProfileIds(): string[] {
    const source = this.options.knownProfiles;
    if (typeof source === 'function') {
      try {
        return source();
      } catch {
        return [];
      }
    }
    return source ?? [];
  }

  private getProfiles(url: URL, res: ServerResponse): void {
    try {
      const path = this.profileReadPath(url.searchParams.get('path'));
      const writePath = this.profileWritePath(url.searchParams.get('path'));
      const head = {
        path: this.relativeToCwd(path),
        writePath: this.relativeToCwd(writePath),
        readOnly: path !== writePath,
        // 运行期读的是启动文件：编辑器写到了别的文件，就得重启才生效
        restartRequired: this.startupProfilePath() !== null && this.startupProfileWritable() !== writePath,
      };
      if (!existsSync(path)) return send(res, 200, { ...head, profiles: [] });
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { profiles?: unknown };
      return send(res, 200, { ...head, profiles: validateProfiles(parsed.profiles) });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async putProfiles(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await readJson(req);
      const path = this.profileWritePath(typeof body.path === 'string' ? body.path : null);
      const profiles = validateProfiles(body.profiles);
      writeFileSync(path, `${JSON.stringify({ profiles }, null, 2)}\n`, 'utf8');
      const startup = this.startupProfilePath();
      const restartRequired = startup !== null && startup !== path;
      return send(res, 200, {
        path: this.relativeToCwd(path),
        writePath: this.relativeToCwd(path),
        readOnly: false,
        restartRequired,
        profiles,
        saved: true,
        note: restartRequired
          ? '已写入 ' + this.relativeToCwd(path) + '；运行期读的是启动时的 profile 文件，重启后生效'
          : '聊天会话的工具集在服务启动时固定；任务图与计划器会读最新 profile',
      });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * 系统提示词预览：把"这个 profile 现在会注入什么上下文"如实算出来。
   *
   * 为什么放在服务端：组装逻辑在 core/prompt/sections.ts，前端复制一份必然漂移。
   * 草稿 profile 也接受（配置台还没保存时就能看），校验不过就 400 说清原因。
   */
  private async previewContext(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await readJson(req);
      if (!body.profile || typeof body.profile !== 'object') {
        return send(res, 400, { error: 'profile 不能为空' });
      }
      const profile = validateProfiles([body.profile])[0];
      const mode = this.options.modeRuntime?.parse(body.mode, this.options.defaultMode ?? 'standard')
        ?? parseMode(body.mode, this.options.defaultMode ?? 'standard');
      const env = await probeProject({ cwd: this.options.cwd });
      const envText = renderProjectEnv(env);
      // 工具名从目录取：预览只关心"菜单里有哪些"，不需要真的构造沙箱/工具实例
      const catalog = new Map(toolCatalog().map((entry) => [entry.id, entry.name]));
      const toolNames = profile.tools.include.map((id) => catalog.get(id) ?? id);
      const promptEnv = {
        cwd: this.options.cwd,
        model: profile.model.model,
        toolNames,
        sessionCreatedAt: new Date().toISOString(),
        envText,
        roleNotes: profile.notes,
        extraSections: this.options.modeRuntime?.sections(mode) ?? modeSections(mode),
      };
      const sections = buildSections(promptEnv).map((section) => ({
        name: section.name,
        order: section.order,
        chars: section.text.length,
        tokensApprox: Math.ceil(section.text.length / 4),
      }));
      const text = buildSystemPrompt(promptEnv);
      return send(res, 200, {
        mode,
        text,
        chars: text.length,
        tokensApprox: Math.ceil(text.length / 4),
        sections,
        toolNames,
      });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /* ------------------------------ 任务图编辑器 ------------------------------ */
  private getGraphs(url: URL, res: ServerResponse): void {
    try {
      const requested = url.searchParams.get('path');
      if (requested) {
        const path = this.graphPath(requested);
        if (!existsSync(path)) return send(res, 404, { error: `找不到任务图：${requested}` });
        const graph = JSON.parse(readFileSync(path, 'utf8')) as TaskGraph;
        return send(res, 200, { path: this.relativeToCwd(path), graph });
      }

      const dir = join(this.options.cwd, '.harness');
      const graphs: Array<{ path: string; id: string; brief: string; nodes: number; mtime: number }> = [];
      const skip = new Set(['runs', 'sessions', 'spill', 'bench', 'tasks']);
      const walk = (current: string, depth: number): void => {
        if (depth > 3) return;
        let names: string[];
        try {
          names = readdirSync(current);
        } catch {
          return;
        }
        for (const name of names) {
          const full = join(current, name);
          if (name.endsWith('.json')) {
            try {
              const parsed = JSON.parse(readFileSync(full, 'utf8')) as TaskGraph;
              if (!Array.isArray(parsed.nodes)) continue;
              graphs.push({
                path: this.relativeToCwd(full),
                id: parsed.id ?? name,
                brief: parsed.brief ?? '',
                nodes: parsed.nodes.length,
                mtime: statSync(full).mtimeMs,
              });
            } catch {
              // 坏文件跳过
            }
          } else if (!skip.has(name) && !name.startsWith('.') && !name.startsWith('test') && !name.startsWith('tmp')) {
            walk(full, depth + 1);
          }
        }
      };
      if (existsSync(dir)) walk(dir, 0);
      // 最近改过的排前面，最多 50 个（测试残留不该刷屏）
      graphs.sort((a, b) => b.mtime - a.mtime);
      return send(res, 200, {
        graphs: graphs.slice(0, 50).map(({ mtime, ...rest }) => rest),
      });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async putGraph(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await readJson(req);
      const path = this.graphPath(typeof body.path === 'string' ? body.path : null);
      const graph = validateTaskGraph(body.graph, this.agentStore().profile('long-horizon'));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');
      return send(res, 200, { path: this.relativeToCwd(path), graph, saved: true });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async planBriefRoute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.planBrief) {
      return send(res, 400, { error: '这个服务没有接计划器（用 --profile 启动才支持）' });
    }
    try {
      const body = await readJson(req);
      const brief = typeof body.brief === 'string' ? body.brief.trim() : '';
      if (!brief) return send(res, 400, { error: 'brief 不能为空' });

      const graph = await this.options.planBrief(brief);
      mkdirSync(join(this.options.cwd, '.harness'), { recursive: true });
      const path = join(this.options.cwd, '.harness', `${graph.id}.json`);
      writeFileSync(path, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');
      return send(res, 200, { path: this.relativeToCwd(path), graph });
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private relativeToCwd(path: string): string {
    return relative(this.options.cwd, path).split(/[\\/]/).join('/');
  }

  /* ------------------------------ 运行视图 ------------------------------ */

  private listRuns(): unknown[] {
    const live = [...this.runs.values()].map((entry) => this.runSummary(entry));
    const liveIds = new Set(this.runs.keys());
    // 磁盘上的历史运行（重启后仍然可见）
    const stored = (this.options.runStore?.list() ?? [])
      .filter((run) => !liveIds.has(run.id))
      .map((run) => ({
        id: run.id,
        graphId: run.graphId,
        brief: run.brief,
        status: run.status,
        kind: run.kind ?? 'orchestrated',
        nodes: run.nodes,
        ledger: run.ledger,
        persisted: true,
      }));
    return [...live, ...stored];
  }

  private runSummary(entry: RunEntry): unknown {
    return {
      id: entry.id,
      graphId: entry.graph.id,
      brief: entry.graph.brief,
      status: entry.status,
      kind: entry.run?.kind ?? 'orchestrated',
      error: entry.error,
      nodes:
        entry.run?.nodes ??
        entry.graph.nodes.map((node) => ({
          nodeId: node.id,
          title: node.title,
          profile: node.profile,
          status: 'pending',
          acceptance: [],
          ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
        })),
      ledger: entry.run?.ledger ?? { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
    };
  }

  private async startRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.options.runGraph) {
      return send(res, 400, { error: '这个服务没有接编排器（用 --profile 启动才支持运行视图）' });
    }
    const body = await readJson(req);
    const raw = typeof body.path === 'string' ? body.path : '';
    if (!raw) return send(res, 400, { error: 'path 不能为空：运行视图需要一份已保存的任务图' });
    let path: string;
    try {
      path = this.graphPath(raw);
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
    if (!existsSync(path)) return send(res, 404, { error: `找不到任务图：${raw}` });

    let graph: TaskGraph;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      // 和图编辑器保存时走同一套校验：不能运行一个连 id/profile 都对不上的图
      graph = validateTaskGraph(raw, this.knownProfileIds());
    } catch (err) {
      return send(res, 400, { error: err instanceof Error ? err.message : '任务图不是合法 JSON' });
    }

    const id = `run_${Date.now().toString(36)}`;
    const entry: RunEntry = { id, graph, status: 'running', events: [], clients: new Set(), run: null };
    this.runs.set(id, entry);
    send(res, 202, { runId: id });

    void (async () => {
      try {
        const run = await this.options.runGraph!(graph, (event) => {
          entry.events.push(event);
          if (event.type === 'run-end') entry.status = event.status === 'completed' ? 'completed' : 'failed';
          for (const client of entry.clients) sse(client, 'run-event', event);
        }, id);
        entry.run = run;
        entry.status = run.status === 'completed' ? 'completed' : 'failed';
        for (const client of entry.clients) sse(client, 'run-done', run);
      } catch (err) {
        entry.status = 'failed';
        entry.error = err instanceof Error ? err.message : String(err);
        for (const client of entry.clients) sse(client, 'run-error', { message: entry.error });
      }
    })();
  }

  private startBaseline(runId: string, res: ServerResponse): void {
    if (!this.options.runGraph) {
      return send(res, 400, { error: '这个服务没有接编排器' });
    }
    const run = this.runs.get(runId)?.run ?? this.options.runStore?.get(runId) ?? null;
    if (!run) return send(res, 404, { error: 'run not found' });
    if (!run.graph) {
      return send(res, 400, { error: '这条运行没有保存任务图快照，无法构造基线（用新版本跑一次即可）' });
    }

    const profileId = this.options.baselineProfileId ?? run.graph.nodes[0]?.profile;
    if (!profileId) return send(res, 400, { error: '任务图里没有可用的 profile' });

    const graph = buildBaselineGraph(run.graph, profileId);
    const baselineId = `base_${Date.now().toString(36)}`;
    const entry: RunEntry = { id: baselineId, graph, status: 'running', events: [], clients: new Set(), run: null };
    this.runs.set(baselineId, entry);
    send(res, 202, { baselineId });

    void (async () => {
      try {
        const result = await this.options.runGraph!(graph, (event) => {
          entry.events.push(event);
          if (event.type === 'run-end') entry.status = event.status === 'completed' ? 'completed' : 'failed';
          for (const client of entry.clients) sse(client, 'run-event', event);
        }, baselineId, 'baseline');
        entry.run = result;
        entry.status = result.status === 'completed' ? 'completed' : 'failed';
        for (const client of entry.clients) sse(client, 'run-done', result);
      } catch (err) {
        entry.status = 'failed';
        entry.error = err instanceof Error ? err.message : String(err);
        for (const client of entry.clients) sse(client, 'run-error', { message: entry.error });
      }
    })();
  }

  private streamRun(id: string, req: IncomingMessage, res: ServerResponse): void {
    const entry = this.runs.get(id);
    if (!entry) {
      // 历史运行：只回一份快照，没有实时事件流
      const stored = this.options.runStore?.get(id) ?? null;
      if (!stored) return send(res, 404, { error: 'run not found' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sse(res, 'snapshot', {
        id: stored.id,
        status: stored.status,
        // 有任务图快照就用它（节点列表能先画出来），没有才退化成空图
        graph: stored.graph ?? { id: stored.graphId, brief: stored.brief, nodes: [] },
        events: [],
        run: stored,
      });
      res.end();
      return;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');
    sse(res, 'snapshot', {
      id: entry.id,
      status: entry.status,
      graph: entry.graph,
      events: entry.events,
      run: entry.run,
      error: entry.error,
    });

    entry.clients.add(res);
    req.on('close', () => {
      entry.clients.delete(res);
    });
  }

  /* ------------------------------ 会话 ------------------------------ */

  private listSessions(): Array<{ id: string; title: string; createdAt: string; model?: string; mode?: WorkMode; workspaceId?: string }> {
    const metas = this.options.store.list();
    return metas
      // 编排器派生的节点会话不是用户开的对话：不进侧栏，但日志仍可审计
      .filter((meta) => !meta.internal)
      .map((meta) => ({
        id: meta.id,
        title: this.titleOf(meta.id),
        createdAt: meta.createdAt,
        model: meta.model,
        mode: this.options.modeRuntime?.parse(meta.mode, 'standard') ?? parseMode(meta.mode, 'standard'),
        workspaceId: meta.workspaceId,
      }))
      // 没有用户消息的会话（测试/空壳）不展示，除非它正被这次运行使用着
      .filter((session) => session.title !== session.id || this.runtimes.has(session.id));
  }

  /** 标题 = 第一条用户消息的前 40 字；读不出来就用 id */
  private titleOf(sessionId: string): string {
    try {
      const { events } = this.options.store.read(sessionId);
      const first = events.find((event) => event.type === 'user/message');
      const text = first?.data?.content as string | undefined;
      if (!text) return sessionId;
      const compact = text.replace(/\s+/g, ' ').trim();
      return compact.length > 40 ? `${compact.slice(0, 40)}…` : compact;
    } catch {
      return sessionId;
    }
  }

  private createSession(mode: WorkMode, model?: string): Session {
    return Session.create(this.options.store, {
      cwd: this.options.cwd,
      model: model ?? this.options.model,
      workspaceId: this.options.workspace?.id,
      mode,
    });
  }

  /** 内建角色 + 用户 profile：长程任务和任务视图都用这份清单。 */
  private prefsPath(): string {
    return join(this.options.cwd, '.harness', 'session-prefs.json');
  }

  private readSessionPrefs(): { pinned: string[]; renames: Record<string, string> } {
    try {
      const parsed = JSON.parse(readFileSync(this.prefsPath(), 'utf8')) as { pinned?: unknown; renames?: unknown };
      return {
        pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter((id): id is string => typeof id === 'string') : [],
        renames: parsed.renames && typeof parsed.renames === 'object' ? Object.fromEntries(Object.entries(parsed.renames).filter(([, value]) => typeof value === 'string')) as Record<string, string> : {},
      };
    } catch {
      return { pinned: [], renames: {} };
    }
  }

  private writeSessionPrefs(body: { pinned?: unknown; renames?: unknown }): void {
    const current = this.readSessionPrefs();
    const pinned = Array.isArray(body.pinned) ? body.pinned.filter((id): id is string => typeof id === 'string') : current.pinned;
    const renames = body.renames && typeof body.renames === 'object' ? Object.fromEntries(Object.entries(body.renames).filter(([, value]) => typeof value === 'string')) as Record<string, string> : current.renames;
    mkdirSync(dirname(this.prefsPath()), { recursive: true });
    writeFileSync(this.prefsPath(), `${JSON.stringify({ version: 1, pinned, renames }, null, 2)}\n`, 'utf8');
  }

  private agentStore(): AgentStore {
    return this.options.agents ?? new AgentStore(this.options.cwd, this.options.model);
  }

  private roleProfiles(): HarnessProfile[] {
    let user: HarnessProfile[] = [];
    try {
      const path = this.profileReadPath(null);
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { profiles?: unknown };
        user = validateProfiles(parsed.profiles);
      }
    } catch {
      // 坏 profile 不阻断界面：退回纯内建角色
    }
    return mergeRoleProfiles(user, this.options.model);
  }

  private ensureRuntime(session: Session): Runtime {
    const existing = this.runtimes.get(session.id);
    if (existing) return existing;

    const clients = new Set<ServerResponse>();
    const pendingApprovals = new Map<string, (outcome: ApprovalOutcome) => void>();
    const pendingQuestions = new Map<string, (answer: AskUserAnswer) => void>();
    const settings = readSessionSettings(session);

    const broadcast = (event: string, data: unknown) => {
      for (const client of clients) sse(client, event, data);
    };

    const askUser = async (request: AskUserRequest): Promise<AskUserAnswer> => new Promise((resolve) => {
      const questionId = `q_${randomUUID()}`;
      pendingQuestions.set(questionId, resolve);
      broadcast('question', {
        questionId,
        question: request.question,
        header: request.header,
        options: request.options ?? [],
        multiSelect: Boolean(request.multiSelect),
      });
      setTimeout(() => {
        if (pendingQuestions.delete(questionId)) {
          resolve({ skipped: true });
          broadcast('question-expired', { questionId });
        }
      }, 300_000).unref?.();
    });

    const handler: ApprovalHandler = async (request: ApprovalRequest) => {
      if (this.approvalPolicy === 'deny') return 'rejected';
      return new Promise<ApprovalOutcome>((resolve) => {
        pendingApprovals.set(request.callId, resolve);
        broadcast('approval', {
          callId: request.callId,
          tool: request.tool,
          displayReason: request.displayReason,
          args: request.args,
        });
        setTimeout(() => {
          if (pendingApprovals.delete(request.callId)) {
            resolve('unavailable');
            broadcast('approval-expired', { callId: request.callId });
          }
        }, this.approvalTimeoutMs).unref?.();
      });
    };

    const runner = this.options.runtimeFactory(session, {
      onText: (delta) => broadcast('text', { delta }),
      onReasoning: (delta) => broadcast('reasoning', { delta }),
      onToolStart: (call) => broadcast('tool-start', { call }),
      // 只推模型可见的文本：ToolResult.value 是给 PTC 结构化用的，可能很大，也不保证可序列化
      onToolResult: (result) =>
        broadcast('tool-result', {
          result: { callId: result.callId, name: result.name, content: result.content, isError: result.isError },
        }),
      onCompact: (result) => broadcast('compacted', { fromSeq: result.fromSeq, toSeq: result.toSeq }),
      onModeEvent: (progress) => broadcast('mode-event', progress),
      askUser,
      hooks: createApprovalHooks({ policy: this.approvalPolicy, handler }),
    }, settings);

    const unsubscribe = session.subscribe((event) => {
      broadcast('event', { type: event.type, seq: event.seq, data: event.data });
      if (event.type === 'turn/start') broadcast('status', { running: true });
      if (event.type === 'turn/end') broadcast('status', { running: false, reason: event.data.reason });
    });

    const runtime: Runtime = { session, runner, clients, settings, pendingApprovals, pendingQuestions, unsubscribe };
    this.runtimes.set(session.id, runtime);
    return runtime;
  }

  private runtimeFor(sessionId: string): Runtime | null {
    const existing = this.runtimes.get(sessionId);
    if (existing) return existing;
    try {
      const session = Session.open(this.options.store, sessionId);
      // 会话归属校验与 CLI 续跑同一条规则：别的会话不能拖进当前工作区继续写。
      if (this.options.workspace) assertSessionWorkspace(session.meta, this.options.workspace);
      return this.ensureRuntime(session);
    } catch {
      return null;
    }
  }

  /* ------------------------------ SSE ------------------------------ */

  private stream(sessionId: string, req: IncomingMessage, res: ServerResponse): void {
    const runtime = this.runtimeFor(sessionId);
    if (!runtime) return send(res, 404, { error: 'session not found' });

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write(': connected\n\n');

    sse(res, 'history', {
      sessionId,
      running: runtime.runner.isRunning,
      mode: runtime.session.meta.mode ?? 'standard',
      model: runtime.session.meta.model ?? this.options.model,
      settings: runtime.settings,
      messages: runtime.session.surfaceEntries().map((entry) => ({ seq: entry.seq, ...entry.message })),
      // 思考不投影进模型历史，但刷新后应该能重放（默认收起）
      thoughts: runtime.session.events
        .filter((event) => event.type === 'assistant/reasoning')
        .map((event) => ({ seq: event.seq, text: String(event.data.content ?? '') })),
      // 进度事件不进模型可见面，但刷新页面后应该还能看到长程任务跑到哪一步
      progress: runtime.session.events
        .filter((event) => event.type === 'mode/progress')
        .map((event) => ({ seq: event.seq, ...(event.data as Record<string, unknown>) })),
    });

    runtime.clients.add(res);
    req.on('close', () => {
      runtime.clients.delete(res);
    });
  }

  /* ------------------------------ 动作 ------------------------------ */

  private async handleMessage(sessionId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const runtime = this.runtimeFor(sessionId);
    if (!runtime) return send(res, 404, { error: 'session not found' });

    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text : '';
    if (!text.trim()) return send(res, 400, { error: 'text 不能为空' });

    // 立刻回 202：真正的执行走 SSE 推送，浏览器不阻塞在请求上
    send(res, 202, { accepted: true });
    void runtime.runner.send(text).catch((err: unknown) => {
      for (const client of runtime.clients) {
        sse(client, 'error', { message: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  private async handleSettings(
    sessionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req);
    if ('permission' in body && !isPermissionMode(body.permission)) {
      return send(res, 400, { error: 'permission 只能是 read-only / workspace-write / danger-full-access' });
    }
    if ('reasoningEffort' in body && body.reasoningEffort !== null && !isReasoningEffort(body.reasoningEffort)) {
      return send(res, 400, { error: 'reasoningEffort 只能是 low / medium / high 或 null' });
    }

    const session = this.runtimes.get(sessionId)?.session ?? Session.open(this.options.store, sessionId);
    if (this.options.workspace) assertSessionWorkspace(session.meta, this.options.workspace);
    const runtime = this.runtimes.get(sessionId);
    const current = runtime?.settings ?? readSessionSettings(session);
    const next: SessionSettings = {
      permission: isPermissionMode(body.permission) ? body.permission : current.permission,
      reasoningEffort: 'reasoningEffort' in body
        ? (isReasoningEffort(body.reasoningEffort) ? body.reasoningEffort : undefined)
        : current.reasoningEffort,
    };
    // null 是"清掉"的显式哨兵：JSON 会丢掉 undefined 字段，不能靠它表达清除
    session.append('session/settings', { ...next, reasoningEffort: next.reasoningEffort ?? null });
    session.flush(true);

    if (runtime) {
      // 必须原地改：Agent 的 getter / 权限 hooks 持有的是这个对象
      Object.assign(runtime.settings, next);
      for (const client of runtime.clients) sse(client, 'settings', { ...next, reasoningEffort: next.reasoningEffort ?? null });
    }
    return send(res, 200, { settings: next });
  }

  private async handleQuestion(
    sessionId: string,
    questionId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return send(res, 404, { error: 'session not found' });
    const body = await readJson(req);
    const resolve = runtime.pendingQuestions.get(questionId);
    if (!resolve) return send(res, 409, { error: '没有待回答的问题' });
    runtime.pendingQuestions.delete(questionId);
    const selected = Array.isArray(body.selected)
      ? body.selected.filter((item): item is string => typeof item === 'string')
      : undefined;
    const answer: AskUserAnswer = {
      answer: typeof body.answer === 'string' ? body.answer : undefined,
      selected,
      skipped: body.skipped === true,
    };
    resolve(answer);
    return send(res, 200, { ok: true });
  }

  private pluginPaths(): { root: string; workspace: string } {
    return {
      root: this.options.pluginRoot ?? this.options.cwd,
      workspace: this.options.pluginsConfigPath ?? join(this.options.cwd, '.harness', 'plugins.json'),
    };
  }

  private workspacePluginEntry(id: string): string | null {
    const paths = this.pluginPaths();
    const builtin = readPluginConfig(join(paths.root, 'plugins.json')).plugins;
    const workspace = readPluginConfig(paths.workspace).plugins;
    const manifest = mergePluginManifests(builtin, workspace).find((plugin) => plugin.id === id);
    if (!manifest?.entry) return null;
    const base = manifest.baseDir ?? dirname(paths.workspace);
    const entry = resolve(base, manifest.entry);
    const allowed = resolve(this.options.cwd, '.harness', 'plugins');
    if (!entry.startsWith(`${allowed}${sep}`)) return null;
    return entry;
  }

  private getPluginEntry(id: string, res: ServerResponse): void {
    const entry = this.workspacePluginEntry(id);
    if (!entry) return send(res, 404, { error: `不是工作区插件：${id}` });
    if (!existsSync(entry)) return send(res, 404, { error: `入口不存在：${entry}` });
    return send(res, 200, { id, entry: this.relativeToCwd(entry), content: readFileSync(entry, 'utf8') });
  }

  private async putPluginEntry(id: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    const entry = this.workspacePluginEntry(id);
    if (!entry) return send(res, 404, { error: `不是工作区插件：${id}` });
    const body = await readJson(req);
    if (typeof body.content !== 'string') return send(res, 400, { error: 'content 必须是字符串' });
    if (body.content.length > 1_000_000) return send(res, 400, { error: '入口文件过大（>1MB）' });
    writeFileSync(entry, body.content, 'utf8');
    return send(res, 200, { ok: true, id, entry: this.relativeToCwd(entry), restartRequired: true });
  }

  private async createPlugin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      return send(res, 400, { error: '插件 id 必须是小写字母开头，只含小写字母、数字、-' });
    }
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : id;
    const description = typeof body.description === 'string' ? body.description.trim() : '';
    const kind = body.kind === 'tool' ? 'tool' : body.kind === 'mode' ? 'mode' : 'service';
    const paths = this.pluginPaths();
    const builtin = readPluginConfig(join(paths.root, 'plugins.json')).plugins;
    const workspace = readPluginConfig(paths.workspace).plugins;
    if (mergePluginManifests(builtin, workspace).some((plugin) => plugin.id === id)) {
      return send(res, 409, { error: `插件已存在：${id}` });
    }

    const pluginDir = join(this.options.cwd, '.harness', 'plugins', id);
    if (existsSync(pluginDir)) return send(res, 409, { error: `目录已存在：${pluginDir}` });
    mkdirSync(pluginDir, { recursive: true });

    const entry = `plugins/${id}/index.ts`;
    const source = kind === 'tool'
      ? `/**\n * ${title}\n * ${description}\n *\n * 这是工作区插件。入口不依赖 harness 内部 import，直接按 PluginContext 结构写。\n */\n\nexport default {\n  id: '${id}',\n  setup(ctx) {\n    ctx.tools.register({\n      name: '${id.replace(/-/g, '_')}',\n      description: ${JSON.stringify(description || title)},\n      parameters: {\n        type: 'object',\n        properties: { text: { type: 'string', description: '输入文本' } },\n        required: ['text'],\n      },\n      isConcurrencySafe: () => true,\n      run: async (args) => ({ text: String(args?.text ?? '') }),\n    });\n  },\n};\n`
      : kind === 'mode'
        ? `/**\n * ${title}\n * ${description}\n *\n * 用户级模式插件：注册后 CLI/Web 的模式列表会出现它；禁用插件即消失。\n */\n\nexport default {\n  id: '${id}',\n  setup(ctx) {\n    ctx.modes.register({\n      id: '${id}',\n      label: ${JSON.stringify(title)},\n      badge: '插件',\n      tagline: ${JSON.stringify(description || title)},\n      whenToUse: ${JSON.stringify(description || title)},\n      driver: 'agent',\n      addsTools: [],\n      requiresProfiles: false,\n      prompt: '你是 ${title}。${description}',\n    });\n  },\n};\n`
        : `/**\n * ${title}\n * ${description}\n *\n * 这是工作区插件。入口不依赖 harness 内部 import，直接按 PluginContext 结构写。\n */\n\nexport default {\n  id: '${id}',\n  setup(ctx) {\n    ctx.provide('${id}.ping', () => 'pong');\n  },\n};\n`;
    writeFileSync(join(pluginDir, 'index.ts'), source, 'utf8');
    writeFileSync(join(pluginDir, 'README.md'), `# ${title}\n\n${description}\n\n- id: \`${id}\`\n- kind: \`${kind}\`\n- entry: \`${entry}\`\n\n修改后重启服务生效。\n`, 'utf8');

    const raw = existsSync(paths.workspace)
      ? JSON.parse(readFileSync(paths.workspace, 'utf8')) as { version?: number; plugins?: Array<Record<string, unknown>> }
      : { version: 1, plugins: [] };
    const entries = Array.isArray(raw.plugins) ? raw.plugins.filter((plugin) => plugin.id !== id) : [];
    entries.push({ id, title, description, entry, enabled: true });
    mkdirSync(dirname(paths.workspace), { recursive: true });
    writeFileSync(paths.workspace, `${JSON.stringify({ version: raw.version ?? 1, plugins: entries }, null, 2)}\n`, 'utf8');

    return send(res, 201, { ok: true, id, title, entry, kind, workspaceConfig: paths.workspace, restartRequired: true });
  }

  private listPlugins(res: ServerResponse): void {
    const paths = this.pluginPaths();
    const builtin = readPluginConfig(join(paths.root, 'plugins.json')).plugins;
    const workspace = readPluginConfig(paths.workspace).plugins;
    const builtinIds = new Set(builtin.map((plugin) => plugin.id));
    const workspaceIds = new Set(workspace.map((plugin) => plugin.id));
    const merged = mergePluginManifests(builtin, workspace);
    const status = new Map((this.options.pluginStatus?.() ?? []).map((item) => [item.id, item]));
    return send(res, 200, {
      root: paths.root,
      workspaceConfig: paths.workspace,
      plugins: merged.map((plugin) => ({
        id: plugin.id,
        title: plugin.title ?? plugin.id,
        description: plugin.description ?? '',
        version: plugin.version ?? null,
        enabled: plugin.enabled !== false,
        required: plugin.required === true,
        requires: plugin.requires ?? [],
        entry: plugin.entry ?? null,
        builtin: builtinIds.has(plugin.id),
        overridden: workspaceIds.has(plugin.id),
        state: status.get(plugin.id)?.state ?? (plugin.enabled === false ? 'disabled' : 'unknown'),
        error: status.get(plugin.id)?.error ?? null,
      })),
    });
  }

  private async togglePlugin(
    id: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req);
    if (typeof body.enabled !== 'boolean') {
      return send(res, 400, { error: 'enabled 必须是布尔值' });
    }
    const paths = this.pluginPaths();
    const builtin = readPluginConfig(join(paths.root, 'plugins.json')).plugins;
    const workspace = readPluginConfig(paths.workspace).plugins;
    const known = mergePluginManifests(builtin, workspace).find((plugin) => plugin.id === id);
    if (!known) return send(res, 404, { error: `没有这个插件：${id}` });
    if (known.required && !body.enabled) {
      return send(res, 400, { error: `基础插件不能禁用：${id}` });
    }

    const entries = workspace.map((plugin) => ({
      id: plugin.id,
      enabled: plugin.enabled,
      config: plugin.config,
      entry: plugin.entry,
      requires: plugin.requires,
    }));
    const existing = entries.find((plugin) => plugin.id === id);
    if (existing) existing.enabled = body.enabled;
    else entries.push({ id, enabled: body.enabled });

    mkdirSync(dirname(paths.workspace), { recursive: true });
    writeFileSync(
      paths.workspace,
      `${JSON.stringify({ version: 1, plugins: entries }, null, 2)}\n`,
      'utf8',
    );
    return send(res, 200, {
      ok: true,
      id,
      enabled: body.enabled,
      restartRequired: true,
      workspaceConfig: paths.workspace,
    });
  }

  private async handleApproval(
    sessionId: string,
    callId: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) return send(res, 404, { error: 'session not found' });

    const body = await readJson(req);
    const decision = body.decision === 'allow' ? 'allowed-once' : 'rejected';
    const resolve = runtime.pendingApprovals.get(callId);
    if (!resolve) return send(res, 409, { error: '没有待处理的审批请求' });

    runtime.pendingApprovals.delete(callId);
    resolve(decision);
    send(res, 200, { ok: true, decision });
  }
}

