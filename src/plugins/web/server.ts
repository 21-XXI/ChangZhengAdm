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
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ApprovalHandler, ApprovalOutcome, ApprovalPolicy, ApprovalRequest } from '../../kernel/approvals.ts';
import { createApprovalHooks } from '../../kernel/approvals.ts';
import { AllowlistStore, deriveAllowMatch } from '../../kernel/allowlist.ts';
import { SnapshotStore } from '../../kernel/snapshots.ts';
import type { IndexStore } from '../../kernel/indexdb.ts';
import type { Metrics } from '../../kernel/metrics.ts';
import type { Logger } from '../../kernel/logging.ts';
import { loadProviders } from '../core/llm/providers.ts';
import type { ProviderConfig } from '../core/llm/providers.ts';
import type { BackendInfo } from '../agent-router/adapter.ts';
import { isPermissionMode, isReasoningEffort, readSessionSettings } from '../../kernel/settings.ts';
import type { SessionSettings } from '../../kernel/settings.ts';
import type { AskUserAnswer, AskUserRequest } from '../core/ask/ask.ts';
import type { CompactResult } from '../../kernel/compact.ts';
import type { ToolCallBlock } from '../../kernel/events.ts';
import type { SessionRunner } from '../../kernel/runner.ts';
import type { SessionStore } from '../../kernel/store.ts';
import type { Workspace } from '../../kernel/workspace.ts';
import { assertSessionWorkspace } from '../../kernel/workspace.ts';
import type { ToolHooks, ToolResult } from '../../kernel/tools/pipeline.ts';
import type { PluginWebRoute } from '../../kernel/plugin/types.ts';
import { Session } from '../../kernel/session.ts';
import { HarnessError } from '../../kernel/ids.ts';
import { toolCatalog } from '../core/presets/profile.ts';
import type { PromptSection } from '../../kernel/prompt/sections.ts';
import { AgentStore } from '../core/agents/store.ts';
import type { WorkMode } from '../workflow/modes/modes.ts';
import { modeCatalog, parseMode, requireMode } from '../workflow/modes/modes.ts';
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
  /** 跑基线时用哪个角色名（默认取编排图首节点的 profile 名） */
  baselineProfileId?: string;
  /** 可选：把 brief 变成任务图（任务图编辑器的"从目标生成"） */
  planBrief?: (brief: string) => Promise<TaskGraph>;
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
  /** 插件事件桥：把会话/运行事件转发到插件总线（memory 等插件订阅） */
  pluginEvents?: (type: string, data: unknown) => void;
  /** 插件注册的 HTTP 路由；在内置路由之后、404 之前处理 */
  pluginRoutes?: () => PluginWebRoute[];
  /** 请求体上限（字节），默认 8 MiB */
  maxBodyBytes?: number;
  /** 审批白名单文件（默认 <cwd>/.harness/approvals.json） */
  approvalsPath?: string;
  /** 隔离不完整时强制逐次审批（shell）；返回警告文本 */
  forceAskFor?: (tool: string) => string | null;
  /** 本地访问令牌；设置后所有 /api/* 需要 header 或 ?token= */
  authToken?: string;
  /** 快照根目录（默认 <cwd>/.harness/snapshots） */
  snapshotsPath?: string;
  /** 派生 SQLite 索引（可选；会话列表/搜索用） */
  index?: IndexStore;
  /** 进程内指标 */
  metrics?: Metrics;
  /** 结构化日志 */
  logger?: Logger;
  /** 插件热重载（id 缺省 = 全部） */
  reloadPlugins?: (id?: string) => Promise<Array<{ id: string; state: 'loaded' | 'failed'; error?: string }>>;
  /** 已注册的插件命令 */
  commands?: () => Array<{ id: string; description?: string }>;
  /** 执行插件命令 */
  runCommand?: (id: string, args: string[]) => Promise<void>;
  /** 更新插件配置（按 schema 校验，持久化并热重载） */
  updatePluginConfig?: (id: string, config: Record<string, unknown>) => Promise<void>;
  /** 外部 CLI 后端列表 */
  externalBackends?: () => BackendInfo[];
  /** 用指定供应商/模型发一次最小请求（live smoke，用户主动触发） */
  testProvider?: (provider: string, model: string) => Promise<string>;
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

async function readJson(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) {
      throw new HarnessError('BODY_TOO_LARGE', `请求体超过上限：${maxBytes} 字节`);
    }
    chunks.push(buffer);
  }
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

/** 插件路由匹配：支持 `/api/x/:id/y` 这样的单段参数（参数由 handler 自己解析） */
function matchPluginPath(pattern: string, pathname: string): boolean {
  if (pattern === pathname) return true;
  if (!pattern.includes(':')) return false;
  const patternParts = pattern.split('/');
  const pathParts = pathname.split('/');
  if (patternParts.length !== pathParts.length) return false;
  for (let index = 0; index < patternParts.length; index++) {
    const segment = patternParts[index];
    if (segment.startsWith(':')) {
      if (!pathParts[index]) return false;
      continue;
    }
    if (segment !== pathParts[index]) return false;
  }
  return true;
}

/** 只接受本机访问：Host 必须是 loopback（挡住 DNS rebinding） */
function isLoopbackHost(host: string): boolean {
  if (!host) return false;
  let name = host;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end === -1) return false;
    name = host.slice(1, end);
  } else {
    const colon = host.lastIndexOf(':');
    if (colon !== -1) name = host.slice(0, colon);
  }
  const lower = name.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

export class WebServer {
  private options: WebServerOptions;
  private runtimes = new Map<string, Runtime>();
  private runs = new Map<string, RunEntry>();
  private server = createServer((req, res) => void this.handle(req, res));
  private appHtml: string;
  private appJs: string;
  private i18nJs: string;
  private xtermJs = '';
  private xtermCss = '';
  private xtermFitJs = '';
  private uiCss: string;
  private renderersJs: string;
  private approvalPolicy: ApprovalPolicy;
  private approvalTimeoutMs: number;
  private maxBodyBytes: number;
  private allowlist: AllowlistStore;
  private snapshots: SnapshotStore;
  private startedAt = Date.now();

  constructor(options: WebServerOptions) {
    this.options = options;
    this.approvalPolicy = options.approvalPolicy ?? 'ask';
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 120_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 8 * 1024 * 1024;
    this.allowlist = new AllowlistStore(options.approvalsPath ?? join(options.cwd, '.harness', 'approvals.json'));
    this.snapshots = new SnapshotStore({ workspace: options.cwd, root: options.snapshotsPath });
    this.appHtml = readFileSync(join(import.meta.dirname, 'app.html'), 'utf8');
    this.appJs = readFileSync(join(import.meta.dirname, 'app.js'), 'utf8');
    this.i18nJs = readFileSync(join(import.meta.dirname, 'i18n.js'), 'utf8');
    try {
      const root = resolve(import.meta.dirname, '..', '..', '..');
      this.xtermJs = readFileSync(join(root, 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'), 'utf8');
      this.xtermCss = readFileSync(join(root, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), 'utf8');
      this.xtermFitJs = readFileSync(join(root, 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'), 'utf8');
    } catch {
      // 缺少 xterm 时终端回退为文本面板
    }
    this.uiCss = readFileSync(join(import.meta.dirname, 'ui.css'), 'utf8');
    this.renderersJs = readFileSync(join(import.meta.dirname, 'renderers.js'), 'utf8');
  }

  /** Host / Origin 守卫：本地服务不该被任意网页或 rebinding 域名驱动 */
  private guardRequest(req: IncomingMessage): string | null {
    const host = String(req.headers.host ?? '');
    if (!isLoopbackHost(host)) {
      return `Host 不被允许：${host || '(空)'}（只接受本机访问）`;
    }
    const origin = req.headers.origin;
    const method = req.method ?? 'GET';
    if (origin && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      try {
        if (new URL(origin).host !== host) {
          return `跨站请求被拒绝：Origin ${origin} 与 Host ${host} 不一致`;
        }
      } catch {
        return `Origin 不合法：${origin}`;
      }
    }
    return null;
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
      // 先中断运行中的 turn，再关 SSE 客户端，避免关服务后还在后台烧 token
      try {
        runtime.runner.abort('shutdown');
      } catch {
        // runner 可能已结束
      }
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

    const guarded = this.guardRequest(req);
    if (guarded) return send(res, 403, { error: guarded });

    if (this.options.authToken && url.pathname.startsWith('/api/')) {
      const header = String(req.headers['x-harness-token'] ?? '');
      const bearer = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      const query = url.searchParams.get('token') ?? '';
      if (header !== this.options.authToken && bearer !== this.options.authToken && query !== this.options.authToken) {
        return send(res, 401, { error: '缺少或错误的访问令牌（HARNESS_WEB_TOKEN）' });
      }
    }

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
          url.pathname === '/memory' ||
          url.pathname === '/cards' ||
          url.pathname === '/terminal' ||
          url.pathname === '/plugins')
      ) {
        return send(
          res,
          200,
          this.appHtml.replace('__HARNESS_TOKEN_VALUE__', JSON.stringify(this.options.authToken ?? '')),
          'text/html',
          NO_STORE,
        );
      }

      if (req.method === 'GET' && url.pathname === '/assets/app.js') {
        return send(res, 200, this.appJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/i18n.js') {
        return send(res, 200, this.i18nJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/xterm.js' && this.xtermJs) {
        return send(res, 200, this.xtermJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/xterm.css' && this.xtermCss) {
        return send(res, 200, this.xtermCss, 'text/css', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/addon-fit.js' && this.xtermFitJs) {
        return send(res, 200, this.xtermFitJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/ui.css') {
        return send(res, 200, this.uiCss, 'text/css', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname === '/assets/renderers.js') {
        return send(res, 200, this.renderersJs, 'application/javascript', NO_STORE);
      }

      if (req.method === 'GET' && url.pathname.startsWith('/assets/cards/')) {
        const name = url.pathname.slice('/assets/cards/'.length);
        if (!/^[A-Za-z0-9_.-]+\.png$/.test(name) || name.includes('..')) {
          return send(res, 404, { error: 'card asset not found' });
        }
        const candidates = [
          join(this.options.cwd, 'resource', 'card', name),
          join(this.options.cwd, '.harness', 'assets', 'cards', name),
          join(import.meta.dirname, '..', '..', '..', 'resource', 'card', name),
          join(import.meta.dirname, '..', '..', '..', '..', 'assets', 'cards', name),
        ];
        const file = candidates.find((candidate) => existsSync(candidate));
        if (!file) return send(res, 404, { error: 'card asset not found' });
        res.writeHead(200, { 'content-type': 'image/png', ...NO_STORE });
        res.end(readFileSync(file));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/assets/background.png') {
        // 桌面端走 adm-asset://；浏览器/预览从工作区或仓库 resource 里取同一张背景
        const candidates = [
          join(this.options.cwd, 'resource', 'background.png'),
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
        const body = await readJson(req, this.maxBodyBytes);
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
          defaultModel: this.options.model,
          models: [...new Set([this.options.model, ...agents.map((agent) => agent.model.model)].filter(Boolean))],
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        return send(res, 200, { rules: this.allowlist.list() });
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshots') {
        const sessionId = url.searchParams.get('session') ?? '';
        if (!sessionId) return send(res, 400, { error: '需要 session 参数' });
        return send(res, 200, { snapshots: this.snapshots.list(sessionId) });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'snapshots' && parts[2]) {
        try {
          const record = this.snapshots.get(parts[2]);
          if (!record) return send(res, 404, { error: '没有这个快照' });
          return send(res, 200, {
            snapshot: record,
            before: this.snapshots.before(parts[2]),
            current: this.snapshots.current(parts[2]),
          });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'snapshots' && parts[2] && parts[3] === 'restore') {
        try {
          const result = this.snapshots.restore(parts[2]);
          return send(res, 200, { ok: true, snapshot: result.record, path: result.path });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }      if (req.method === 'POST' && url.pathname === '/api/approvals') {
        const body = await readJson(req, this.maxBodyBytes);
        try {
          const rule = this.allowlist.add({
            tool: String(body.tool ?? ''),
            match: String(body.match ?? ''),
            note: typeof body.note === 'string' ? body.note : undefined,
          });
          return send(res, 201, { rule, rules: this.allowlist.list() });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (req.method === 'DELETE' && parts[0] === 'api' && parts[1] === 'approvals' && parts[2]) {
        const removed = this.allowlist.remove(parts[2]);
        return removed
          ? send(res, 200, { ok: true, rules: this.allowlist.list() })
          : send(res, 404, { error: '没有这条白名单规则' });
      }

      if (req.method === 'GET' && url.pathname === '/api/session-prefs') {
        return send(res, 200, this.readSessionPrefs());
      }
      if (req.method === 'PUT' && url.pathname === '/api/session-prefs') {
        const body = await readJson(req, this.maxBodyBytes);
        this.writeSessionPrefs(body);
        return send(res, 200, this.readSessionPrefs());
      }

      if (req.method === 'GET' && url.pathname === '/api/providers') {
        const table = loadProviders(this.options.cwd);
        return send(res, 200, {
          defaultProvider: table.defaultProvider ?? null,
          providers: table.providers,
          keySet: Object.fromEntries(
            Object.entries(table.providers).map(([id, provider]: [string, ProviderConfig]) => [
              id,
              provider.apiKeyEnv ? Boolean(process.env[provider.apiKeyEnv]) : true,
            ]),
          ),
        });
      }

      if (req.method === 'PUT' && url.pathname === '/api/providers') {
        try {
          const body = await readJson(req, this.maxBodyBytes);
          if (!body.providers || typeof body.providers !== 'object' || Array.isArray(body.providers)) {
            return send(res, 400, { error: 'providers 必须是对象' });
          }
          const dir = join(this.options.cwd, '.harness');
          mkdirSync(dir, { recursive: true });
          const file = join(dir, 'providers.json');
          const previous = existsSync(file) ? readFileSync(file, 'utf8') : null;
          const payload = {
            version: 1,
            ...(typeof body.defaultProvider === 'string' ? { defaultProvider: body.defaultProvider } : {}),
            providers: body.providers,
          };
          writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
          try {
            const checked = loadProviders(this.options.cwd);
            return send(res, 200, { ok: true, defaultProvider: checked.defaultProvider ?? null, providers: checked.providers });
          } catch (error) {
            if (previous === null) rmSync(file, { force: true });
            else writeFileSync(file, previous, 'utf8');
            throw error;
          }
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/providers/test') {
        if (!this.options.testProvider) return send(res, 501, { error: '没有接入供应商连接测试' });
        try {
          const body = await readJson(req, this.maxBodyBytes);
          const provider = typeof body.provider === 'string' ? body.provider : '';
          const model = typeof body.model === 'string' ? body.model : '';
          if (!provider || !model) return send(res, 400, { error: '需要 provider 与 model' });
          const text = await this.options.testProvider(provider, model);
          return send(res, 200, { ok: true, text });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/agent-backends') {
        return send(res, 200, { backends: this.options.externalBackends?.() ?? [] });
      }

      if (req.method === 'GET' && url.pathname === '/api/plugins') {
        return this.listPlugins(res);
      }

      if (req.method === 'GET' && url.pathname === '/api/commands') {
        return send(res, 200, { commands: this.options.commands?.() ?? [] });
      }

      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'commands' && parts[2] && parts[3] === 'run') {
        if (!this.options.runCommand) return send(res, 501, { error: '没有接入插件命令' });
        try {
          const body = await readJson(req, this.maxBodyBytes);
          const args = Array.isArray(body.args) ? body.args.map((value: unknown) => String(value)) : [];
          await this.options.runCommand(parts[2], args);
          return send(res, 200, { ok: true });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (req.method === 'PUT' && parts[0] === 'api' && parts[1] === 'plugins' && parts[2] && parts[3] === 'config') {
        if (!this.options.updatePluginConfig) return send(res, 501, { error: '没有接入插件配置更新' });
        try {
          const body = await readJson(req, this.maxBodyBytes);
          if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
            return send(res, 400, { error: 'config 必须是对象' });
          }
          await this.options.updatePluginConfig(parts[2], body.config as Record<string, unknown>);
          return send(res, 200, { ok: true });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/plugins/reload') {
        if (!this.options.reloadPlugins) return send(res, 501, { error: '没有接入插件热重载' });
        try {
          const body = await readJson(req, this.maxBodyBytes);
          const id = typeof body.id === 'string' && body.id ? body.id : undefined;
          const results = await this.options.reloadPlugins(id);
          return send(res, 200, { results });
        } catch (error) {
          return send(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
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

      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'plugins' && parts[2] && parts[3] === 'uninstall') {
        return await this.uninstallPlugin(parts[2], res);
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

      if (req.method === 'GET' && url.pathname === '/api/metrics') {
        return send(res, 200, {
          ok: true,
          ...(this.options.metrics?.snapshot() ?? {
            uptimeMs: Date.now() - this.startedAt,
            counters: {},
          }),
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        const running = [...this.runtimes.values()].filter((runtime) => runtime.runner.isRunning).length;
        return send(res, 200, {
          ok: true,
          uptimeMs: Date.now() - this.startedAt,
          sessions: this.runtimes.size,
          running,
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return send(res, 200, { sessions: this.listSessions(url.searchParams.get('q') ?? '') });
      }

      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJson(req, this.maxBodyBytes);
        let mode: string;
        try {
          mode = body.mode === undefined
            ? (this.options.defaultMode ?? 'standard')
            : (this.options.modeRuntime?.require(String(body.mode)) ?? requireMode(body.mode));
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
            const body = await readJson(req, this.maxBodyBytes);
            const graph = validateTaskGraph(body.graph, this.agentStore().profile('long-horizon'));
            const task = updateTask(this.options.cwd, sessionId, { graph })
              ?? saveTask(this.options.cwd, { sessionId, graph, status: 'planned' });
            return send(res, 200, { task });
          }
        }
      }

      // 插件路由（记忆库等）：放在内置路由之后，避免插件抢核心 API
      for (const route of this.options.pluginRoutes?.() ?? []) {
        if (route.method !== req.method || !matchPluginPath(route.path, url.pathname)) continue;
        await route.handler(req, res);
        return;
      }

      send(res, 404, { error: 'not found' });
    } catch (err) {
      // 坏 JSON / 未知模式都是客户端问题，不要报成服务端 500
      if (err instanceof HarnessError && err.code === 'BODY_TOO_LARGE') {
        return send(res, 413, { error: err.message });
      }
      if (err instanceof HarnessError && (err.code === 'INVALID_JSON' || err.code === 'MODE_INVALID')) {
        return send(res, 400, { error: err.message });
      }
      this.options.metrics?.inc('http.errors');
      this.options.logger?.error('http.error', {
        method: req.method,
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      });
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /* ------------------------------ 工作区路径守卫 ------------------------------ */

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

  /** 任务图的读/写路径；不带 path 时落到 .harness/ 下的新文件 */
  private graphPath(raw: string | null | undefined): string {
    if (raw) return this.insideWorkspacePath(raw, '任务图');
    return join(this.options.cwd, '.harness', `graph_${Date.now().toString(36)}.json`);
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
      const body = await readJson(req, this.maxBodyBytes);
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
      return send(res, 400, { error: '这个服务没有接计划器（宿主没有注入 planBrief）' });
    }
    try {
      const body = await readJson(req, this.maxBodyBytes);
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
      return send(res, 400, { error: '这个服务没有接编排器（宿主没有注入 runGraph）' });
    }
    const body = await readJson(req, this.maxBodyBytes);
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
      // 和图编辑器保存时走同一套校验：不能运行一个连 id/角色都对不上的图
      graph = validateTaskGraph(raw, this.agentStore().profile('long-horizon'));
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
        // 运行结束 → 插件总线：记忆插件按节点生成带验收的 Episode
        this.options.pluginEvents?.('run:end', { run });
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
    if (!profileId) return send(res, 400, { error: '任务图里没有可用的角色名' });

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
        this.options.pluginEvents?.('run:end', { run: result });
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

  private listSessions(query = ''): Array<{ id: string; title: string; createdAt: string; model?: string; mode?: WorkMode; workspaceId?: string }> {
    const fromIndex = this.options.index && this.options.index.sessionCount() > 0
      ? (query ? this.options.index.searchSessions(query, 200) : this.options.index.listSessions(200))
      : null;
    if (fromIndex) {
      return fromIndex
        .filter((row) => !row.internal)
        .map((row) => ({
          id: row.id,
          title: row.title,
          createdAt: row.createdAt,
          model: row.model,
          mode: this.options.modeRuntime?.parse(row.mode, 'standard') ?? parseMode(row.mode, 'standard'),
          workspaceId: row.workspaceId,
        }))
        .filter((session) => session.title !== session.id || this.runtimes.has(session.id));
    }
    const metas = this.options.store.list();
    return metas
      // 编排器派生的节点会话不是用户开的对话：不进侧栏，但日志仍可审计
      .filter((meta) => !meta.internal)
      .filter((meta) => {
        if (!query) return true;
        const needle = query.toLowerCase();
        return meta.id.toLowerCase().includes(needle) || this.titleOf(meta.id).toLowerCase().includes(needle);
      })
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
    const session = Session.create(this.options.store, {
      cwd: this.options.cwd,
      model: model ?? this.options.model,
      workspaceId: this.options.workspace?.id,
      mode,
    });
    this.options.metrics?.inc('sessions.created');
    return session;
  }

  /** 会话轨置顶/重命名：服务端落 `.harness/session-prefs.json` */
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
          allowMatch: deriveAllowMatch(request.tool, request.args),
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
      hooks: createApprovalHooks({
        policy: this.approvalPolicy,
        handler,
        allowlist: this.allowlist,
        forceAskFor: this.options.forceAskFor,
        // 审批结果也是学习信号：记忆插件用它统计违规
        onDecision: (request, outcome) => {
          this.options.pluginEvents?.('approval:decision', {
            sessionId: session.id,
            callId: request.callId,
            tool: request.tool,
            outcome,
          });
        },
      }),
    }, settings);

    const unsubscribe = session.subscribe((event) => {
      broadcast('event', { type: event.type, seq: event.seq, data: event.data });
      if (event.type === 'turn/start') broadcast('status', { running: true });
      if (event.type === 'turn/end') broadcast('status', { running: false, reason: event.data.reason });
      const metrics = this.options.metrics;
      const logger = this.options.logger;
      if (metrics) {
        if (event.type === 'turn/start') metrics.inc('turns.started');
        if (event.type === 'turn/end') {
          metrics.inc('turns.ended');
          if ((event.data.reason as { kind?: string } | undefined)?.kind === 'error') metrics.inc('turns.errors');
        }
        if (event.type === 'tool/call') metrics.inc('tools.called');
        if (event.type === 'tool/result' && event.data.isError === true) metrics.inc('tools.errors');
        if (event.type === 'assistant/message') {
          const usage = event.data.usage as { inputTokens?: number; outputTokens?: number } | undefined;
          metrics.inc('tokens.input', usage?.inputTokens ?? 0);
          metrics.inc('tokens.output', usage?.outputTokens ?? 0);
        }
      }
      if (logger) {
        const traceId = `${session.id}:${String(event.data.turn ?? event.data.callId ?? '')}`;
        if (event.type === 'turn/start') logger.info('turn.start', { traceId, sessionId: session.id, turn: event.data.turn });
        if (event.type === 'turn/end') {
          logger.info('turn.end', { traceId, sessionId: session.id, turn: event.data.turn, reason: event.data.reason });
        }
        if (event.type === 'tool/call') {
          logger.debug('tool.call', { traceId, sessionId: session.id, callId: event.data.callId, tool: event.data.name });
        }
      }
      // 插件总线：记忆等插件只读消费，不新增 session event type
      this.options.pluginEvents?.('session:event', {
        sessionId: session.id,
        mode: session.meta.mode,
        model: session.meta.model,
        type: event.type,
        data: event.data,
      });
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

    const body = await readJson(req, this.maxBodyBytes);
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
    const body = await readJson(req, this.maxBodyBytes);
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
    const body = await readJson(req, this.maxBodyBytes);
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
    const body = await readJson(req, this.maxBodyBytes);
    if (typeof body.content !== 'string') return send(res, 400, { error: 'content 必须是字符串' });
    if (body.content.length > 1_000_000) return send(res, 400, { error: '入口文件过大（>1MB）' });
    writeFileSync(entry, body.content, 'utf8');
    return send(res, 200, { ok: true, id, entry: this.relativeToCwd(entry), restartRequired: true });
  }

  private async createPlugin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req, this.maxBodyBytes);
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
        config: plugin.config ?? {},
        configSchema: plugin.configSchema ?? null,
      })),
    });
  }

  /** 卸载工作区插件：删目录 + 删清单条目（基础插件与越界目录拒绝） */
  private async uninstallPlugin(id: string, res: ServerResponse): Promise<void> {
    const paths = this.pluginPaths();
    const builtin = readPluginConfig(join(paths.root, 'plugins.json')).plugins;
    const workspace = readPluginConfig(paths.workspace).plugins;
    const known = mergePluginManifests(builtin, workspace).find((plugin) => plugin.id === id);
    if (!known) return send(res, 404, { error: `没有这个插件：${id}` });
    if (known.required || builtin.some((plugin) => plugin.id === id)) {
      return send(res, 400, { error: `内置/基础插件不能卸载：${id}（用户插件可以禁用或卸载）` });
    }

    const allowed = resolve(this.options.cwd, '.harness', 'plugins');
    const target = resolve(allowed, id);
    if (!target.startsWith(`${allowed}${sep}`)) {
      return send(res, 400, { error: `插件目录越界：${id}` });
    }
    const removedDir = existsSync(target);
    if (removedDir) rmSync(target, { recursive: true, force: true });

    const entries = workspace.filter((plugin) => plugin.id !== id);
    mkdirSync(dirname(paths.workspace), { recursive: true });
    writeFileSync(paths.workspace, `${JSON.stringify({ version: 1, plugins: entries }, null, 2)}\n`, 'utf8');
    return send(res, 200, {
      ok: true,
      id,
      removedDir,
      restartRequired: true,
      workspaceConfig: paths.workspace,
    });
  }

  private async togglePlugin(
    id: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const body = await readJson(req, this.maxBodyBytes);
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

    const entries: Array<{
      id: string;
      enabled?: boolean;
      config?: unknown;
      entry?: string;
      requires?: string[];
    }> = workspace.map((plugin) => ({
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

    const body = await readJson(req, this.maxBodyBytes);
    const decision = body.decision === 'allow' ? 'allowed-once' : 'rejected';
    const resolve = runtime.pendingApprovals.get(callId);
    if (!resolve) return send(res, 409, { error: '没有待处理的审批请求' });

    runtime.pendingApprovals.delete(callId);
    resolve(decision);
    send(res, 200, { ok: true, decision });
  }
}

