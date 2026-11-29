/**
 * 前端行为测试：把 app.js 放进 vm + 假 DOM 里真跑，并向它派发真实的 SSE 事件。
 *
 * 这条测试的来历很实在：app.js 曾经有一处括号不配对，整份脚本语法错误 →
 * 页面白屏，而服务端测试只检查了"HTML 里有 app.js"，全绿。
 *
 * 后来又补了一层：只测"能执行"不够。用户看到的是**时间线**——
 * 最终回答不能在收尾时消失、工具卡必须插在它发生的位置、并行审批不能互相覆盖。
 * 这些只有派发事件、再读渲染出来的文本才能发现。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';

class FakeEl {
  tagName: string;
  children: any[] = [];
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  value = '';
  checked = false;
  className = '';
  handlers: Record<string, Array<(event?: any) => any>> = {};
  classList = {
    add: (name: string) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      set.add(name);
      this.className = [...set].join(' ');
    },
    remove: (name: string) => {
      this.className = this.className.split(/\s+/).filter((item) => item && item !== name).join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const has = this.className.split(/\s+/).includes(name);
      const next = force === undefined ? !has : force;
      if (next) this.classList.add(name);
      else this.classList.remove(name);
      return next;
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };
  private _text = '';
  private _html = '';
  private _scrollTop = 0;

  constructor(tag: string) {
    this.tagName = tag;
  }
  get textContent() { return this._text; }
  set textContent(value: string) { this._text = String(value); this.children = []; }
  get innerHTML() { return this._html; }
  set innerHTML(value: string) { this._html = String(value); }
  get scrollHeight() { return 1000; }
  get scrollTop() { return this._scrollTop; }
  set scrollTop(value: number) { this._scrollTop = value; }
  get clientHeight() { return 500; }
  getBoundingClientRect() { return { left: 100, top: 0, right: 160, bottom: 40, width: 60, height: 40 }; }
  append(...nodes: any[]) {
    for (const node of nodes.flat()) if (node !== undefined && node !== null && node !== '') this.children.push(node);
  }
  appendChild(node: any) { this.children.push(node); return node; }
  prepend(node: any) { this.children.unshift(node); }
  setAttribute(key: string, value: unknown) {
    if (key === 'class') this.className = String(value);
    else (this as any)[key] = value;
  }
  removeAttribute(key: string) {
    if (key === 'class') this.className = '';
    else delete (this as any)[key];
  }
  addEventListener(name: string, fn: (event?: any) => any) { (this.handlers[name] ??= []).push(fn); }
  removeEventListener(name: string, fn: (event?: any) => any) {
    this.handlers[name] = (this.handlers[name] ?? []).filter((item) => item !== fn);
  }
  querySelector() { return new FakeEl('div'); }
  querySelectorAll() { return []; }
  remove() {}
  focus() {}
  closest() { return null; }
  click() { for (const fn of this.handlers.click ?? []) fn({ preventDefault() {}, currentTarget: this, target: this }); }
}

interface SseSource {
  url: string;
  closed: boolean;
  emit(name: string, data: unknown): void;
}

function makeContext(options: { pathname?: string; runs?: any[]; graph?: any; task?: any; sessionMode?: string; adm?: any } = {}) {
  const elements: Record<string, FakeEl> = {};
  const sources: SseSource[] = [];
  const calls: string[] = [];
  const documents = {
    createElement: (tag: string) => new FakeEl(tag),
    querySelector(selector: string) {
      elements[selector] ??= new FakeEl(selector);
      return elements[selector];
    },
    getElementById(id: string) {
      const found = findAll((documents as any).body, (node: any) => node.id === id)[0];
      if (found) return found;
      elements[`#${id}`] ??= new FakeEl(id);
      return elements[`#${id}`];
    },
    addEventListener() {},
    body: new FakeEl('body'),
    documentElement: new FakeEl('html'),
    querySelectorAll() { return []; },
  };

  class FakeEventSource implements SseSource {
    url: string;
    closed = false;
    private handlers: Record<string, Array<(event: any) => void>> = {};
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    addEventListener(name: string, fn: (event: any) => void) { (this.handlers[name] ??= []).push(fn); }
    close() { this.closed = true; }
    emit(name: string, data: unknown) {
      for (const fn of this.handlers[name] ?? []) fn({ data: JSON.stringify(data) });
    }
  }

  const stub = (url: string) => {
    if (url.includes('/api/tool-catalog')) {
      return {
        tools: [
          { id: 'read', name: 'read', description: '读文件', tokensApprox: 74 },
          { id: 'write', name: 'write', description: '写文件', tokensApprox: 60 },
        ],
        mcp: [
          { name: 'github__search_issues', server: 'github', originalName: 'search_issues', description: '搜索 issue' },
        ],
      };
    }
    if (url.includes('/api/env')) return { env: { shell: { kind: 'pwsh' }, packageManager: 'pnpm', probes: [] }, text: '' };
    if (url.includes('/api/modes')) {
      return {
        modes: [
          { id: 'standard', label: '标准模式' },
          { id: 'long-horizon', label: '长程任务' },
          { id: 'ptc', label: 'PTC 批量工具' },
        ],
        defaultMode: 'standard',
        models: ['m'],
        defaultModel: 'm',
      };
    }
    if (url.includes('/task')) return { task: options.task ?? null };
    if (url.includes('/api/agents')) {
      return {
        path: '/tmp/.harness/agents.json',
        agents: {
          standard: {
            model: { provider: 'deepseek', model: 'deepseek-chat' },
            tools: { include: ['read', 'write'] },
            scope: { read: ['**'], write: ['**'], deny: [] },
            sandbox: 'workspace-write', context: { window: 64000 },
            compaction: { enabled: true, thresholdRatio: 0.75, retainRatio: 0.16 },
          },
          ptc: {
            model: { provider: 'deepseek', model: 'deepseek-chat' },
            tools: { include: ['read'] }, scope: { read: ['**'], write: [] },
            sandbox: 'read-only', context: { window: 64000 },
            compaction: { enabled: true, thresholdRatio: 0.75, retainRatio: 0.16 },
          },
          'long-horizon': {
            model: { provider: 'deepseek', model: 'deepseek-chat' },
            tools: { include: ['read'] }, scope: { read: ['**'], write: [] },
            sandbox: 'read-only', context: { window: 64000 },
            compaction: { enabled: true, thresholdRatio: 0.75, retainRatio: 0.16 },
          },
        },
      };
    }
    if (url.includes('/api/plugins')) {
      return {
        root: '/tmp/plugins',
        plugins: [
          { id: 'presets', title: 'Agent 预设', description: '默认角色', enabled: true, required: true, requires: [], builtin: true, overridden: false },
          { id: 'mode-ptc', title: 'PTC 批量工具模式', description: '批量调用', enabled: true, required: false, requires: ['modes', 'ptc'], builtin: true, overridden: false },
        ],
      };
    }
    if (url.includes('/api/sessions')) {
      return {
        sessions: [{ id: 'sess_1', title: '演示', createdAt: '', model: 'm', mode: options.sessionMode ?? 'standard' }],
      };
    }
    if (url.includes('/api/graphs')) {
      if (url.includes('path=') && options.graph) return { path: 'g.json', graph: options.graph };
      return {
        graphs: options.graph
          ? [{ path: 'g.json', id: options.graph.id, brief: options.graph.brief, nodes: options.graph.nodes.length }]
          : [],
      };
    }
    if (url.includes('/api/runs')) return { runs: options.runs ?? [] };
    if (url.includes('/api/memory/episodes')) {
      return {
        episodes: [],
        summary: { total: 0, strong: 0, weak: 0, learnable: 0, meanReward: null, recentDelta: null, corrupted: false, segments: [], lastHash: null },
      };
    }
    if (url.includes('/api/memory/lessons')) return { lessons: [], total: 0 };
    if (url.includes('/api/gate')) {
      return {
        current: { policyId: 'pol_base', parentId: null, spec: {}, createdAt: '' },
        candidates: [],
        achievements: [],
        thresholds: { minSamples: 20, minWinRate: 0.6, minBootLB: 0, maxCostRegression: 0.15 },
      };
    }
    return {};
  };

  const context: any = {
    document: documents,
    window: {
      MHRenderers: { get: () => (text: string) => `<p>${text}</p>` },
      addEventListener() {},
      innerWidth: 1600,
      ...(options.adm ? { adm: options.adm } : {}),
    },
    location: { pathname: options.pathname ?? '/' },
    history: { pushState() {} },
    localStorage: { getItem: () => 'markdown', setItem() {} },
    fetch: async (url: string, options: any = {}) => {
      const method = String(options.method || 'GET').toUpperCase();
      calls.push(`${method} ${String(url)}`);
      if (method === 'POST' && String(url).endsWith('/api/sessions')) {
        return { ok: true, status: 200, json: async () => ({ id: 'sess_new' }) };
      }
      return { ok: true, status: 200, json: async () => stub(String(url)) };
    },
    EventSource: FakeEventSource,
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout,
    clearTimeout,
    console,
  };
  context.globalThis = context;
  vm.createContext(context);
  return { context, elements, sources, calls };
}

function flatten(node: any): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node !== 'object') return '';
  const own = `${node._text ?? ''}${node._html ?? ''}`;
  const kids = (node.children ?? []).map(flatten).join('');
  return own + kids;
}

function findAll(node: any, predicate: (node: any) => boolean, out: any[] = []): any[] {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  for (const child of node.children ?? []) findAll(child, predicate, out);
  return out;
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

async function boot(options: Parameters<typeof makeContext>[0] = {}) {
  const ctx = makeContext(options);
  const source = readFileSync(join(process.cwd(), 'src', 'plugins', 'web', 'app.js'), 'utf8');
  vm.runInContext(source, ctx.context);
  await tick(200);
  return ctx;
}

test('app.js 能真的执行：不抛错，且侧栏与主区都渲染出内容', async () => {
  const { elements } = await boot();

  const sidebar = elements['#sidebar'];
  const main = elements['#main'];
  assert.ok(sidebar, '侧栏应被渲染');
  assert.ok(main, '主区应被渲染');
  assert.ok((sidebar?.children.length ?? 0) >= 3, `侧栏内容过少：${sidebar?.children.length}`);
  assert.ok((main?.children.length ?? 0) >= 2, `主区内容过少：${main?.children.length}`);
});

test('app.js 里不再出现未闭合的调用（语法检查）', () => {
  const source = readFileSync(join(process.cwd(), 'src', 'plugins', 'web', 'app.js'), 'utf8');
  // new Function 只编译不执行：能抓语法错误，比"字符串里有关键字"强得多
  assert.doesNotThrow(() => new Function(source));
});

test('最终回答不会在收尾时消失，工具卡按发生顺序插进时间线', async () => {
  const { elements, sources } = await boot();
  const stream = sources[0];
  assert.ok(stream, '打开会话后应建立 SSE 连接');

  stream.emit('history', { sessionId: 'sess_1', running: true, messages: [{ role: 'user', content: '你好' }] });
  stream.emit('text', { delta: '先读文件' });
  stream.emit('event', { type: 'assistant/message', data: { message: { role: 'assistant', content: '先读文件' } } });
  stream.emit('tool-start', { call: { id: 'call_1', name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) } });
  stream.emit('tool-result', { result: { callId: 'call_1', name: 'read', content: '文件内容', isError: false } });
  stream.emit('text', { delta: '最终回答：做完了' });
  stream.emit('event', { type: 'assistant/message', data: { message: { role: 'assistant', content: '最终回答：做完了' } } });
  stream.emit('status', { running: false, reason: { kind: 'complete' } });
  await tick();

  const text = flatten(elements['#main']);
  assert.ok(text.includes('你好'), `用户消息丢了：${text}`);
  assert.ok(text.includes('先读文件'), `工具调用前的文本被 tool-start 清掉了：${text}`);
  assert.ok(text.includes('文件内容'), `工具结果没渲染：${text}`);
  assert.ok(text.includes('最终回答：做完了'), `最终回答在 turn 结束时消失了：${text}`);

  const before = text.indexOf('先读文件');
  const tool = text.indexOf('read');
  const after = text.indexOf('最终回答：做完了');
  assert.ok(before >= 0 && tool > before && after > tool, `时间线顺序不对：${before},${tool},${after}`);
  assert.equal(text.split('最终回答：做完了').length - 1, 1, '最终回答被重复渲染了');
});

test('并行审批：弹窗一次一张，决定后下一张顶上；过期按 callId 移除', async () => {
  const { elements, sources, calls } = await boot();
  const stream = sources[0];

  stream.emit('approval', { callId: 'a1', tool: 'danger', displayReason: 'danger: cmd1' });
  stream.emit('approval', { callId: 'a2', tool: 'danger', displayReason: 'danger: cmd2' });
  await tick();

  const modal = elements['#modal-root'];
  let text = flatten(modal);
  assert.equal(text.split('需要批准').length - 1, 1, `弹窗一次只显示一张：${text}`);
  assert.ok(text.includes('（1/2）'), '应标出队列位置');
  assert.ok(text.includes('danger: cmd1') && !text.includes('danger: cmd2'));

  let allowButtons = findAll(modal, (node) => node.className === 'btn-ok');
  assert.equal(allowButtons.length, 1);
  allowButtons[0].click();
  await tick();

  text = flatten(modal);
  assert.equal(text.split('需要批准').length - 1, 1, '决定一张后下一张顶上');
  assert.ok(text.includes('danger: cmd2'));
  assert.ok(!text.includes('danger: cmd1'));
  assert.ok(calls.some((url) => url.includes('/approval/a1')), '应该向 a1 提交决定');

  // 第二张过期：弹窗清空
  stream.emit('approval-expired', { callId: 'a2' });
  await tick();
  assert.equal(flatten(modal).split('需要批准').length - 1, 0, '过期的审批应按 callId 移除');
});

test('对齐询问框：选项可直接点，回答提交到会话 question 接口', async () => {
  const { elements, sources, calls } = await boot();
  const stream = sources[0];
  stream.emit('question', {
    questionId: 'q1',
    header: '目标',
    question: '这次要做到哪一步？',
    options: [{ label: '只修 bug' }, { label: '顺手重构' }],
    multiSelect: false,
  });
  await tick();

  const modal = elements['#modal-root'];
  const text = flatten(modal);
  assert.ok(text.includes('这次要做到哪一步？'), `应显示问题：${text}`);
  assert.ok(text.includes('只修 bug') && text.includes('顺手重构'));
  const option = findAll(modal, (node) => node.className === 'question-option')[0];
  assert.ok(option, '应有可点选项');
  option.click();
  await tick();

  assert.ok(calls.some((url) => url.includes('/question/q1')), '选项应提交到 question 接口');
  assert.equal(flatten(elements['#modal-root']).split('这次要做到哪一步？').length - 1, 0, '回答后弹窗关闭');
});

test('运行视图：实时事件把节点卡点亮（不是等刷新才有内容）', async () => {
  const { elements, sources } = await boot({
    pathname: '/runs',
    runs: [
      {
        id: 'run_1',
        graphId: 'g1',
        brief: '演示',
        status: 'running',
        nodes: [
          { nodeId: 'n1', title: '一', profile: 'implement', status: 'pending', acceptance: [], ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 } },
        ],
        ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
      },
    ],
  });

  const stream = sources.find((source) => source.url.includes('/api/runs/run_1/stream'));
  assert.ok(stream, '运行视图应该订阅运行的 SSE，而不是只拉一次列表');

  stream.emit('snapshot', {
    id: 'run_1',
    status: 'running',
    graph: { id: 'g1', brief: '演示', nodes: [{ id: 'n1', title: '一', profile: 'implement' }] },
    // 中途连上：快照里已经发生的事件必须被重放，否则节点会一直显示 pending
    events: [{ type: 'node-start', nodeId: 'n1', title: '一', profile: 'implement' }, { type: 'node-text', nodeId: 'n1', delta: '已经跑了一半' }],
    run: null,
  });
  stream.emit('run-event', { type: 'node-text', nodeId: 'n1', delta: '，继续' });
  await tick();

  let text = flatten(elements['#main']);
  assert.ok(text.includes('已经跑了一半'), `快照里的事件应被重放：${text}`);
  assert.ok(text.includes('，继续'), `后续事件应增量追加：${text}`);
  assert.ok(text.includes('running'), `节点/整体状态应显示 running：${text}`);

  stream.emit('run-event', { type: 'node-end', nodeId: 'n1', status: 'passed', ledger: { inputTokens: 120, outputTokens: 12, retries: 0, steps: 1 } });
  stream.emit('run-event', { type: 'run-end', runId: 'run_1', status: 'completed', ledger: { inputTokens: 120, outputTokens: 12, retries: 0, steps: 1 } });
  stream.emit('run-done', {
    id: 'run_1',
    graphId: 'g1',
    brief: '演示',
    status: 'completed',
    nodes: [{ nodeId: 'n1', title: '一', profile: 'implement', status: 'passed', acceptance: [], ledger: { inputTokens: 120, outputTokens: 12, retries: 0, steps: 1 } }],
    ledger: { inputTokens: 120, outputTokens: 12, retries: 0, steps: 1 },
  });
  await tick();

  text = flatten(elements['#main']);
  assert.ok(text.includes('passed'), `节点结束后状态应更新：${text}`);
  assert.equal(stream.closed, true, '运行结束后应断开 SSE，否则 EventSource 会无限重连');
});

test('样式把滚动关在容器里，并保住 901–1024 的侧栏', () => {
  const css = readFileSync(join(process.cwd(), 'src', 'plugins', 'web', 'ui.css'), 'utf8');
  // 整页不允许滚动：滚动只发生在 .flow / .panel 内部
  assert.match(css, /html,\s*body\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /#frame\s*\{[^}]*height:\s*100vh[^}]*overflow:\s*hidden/);
  // flex 子项必须能收缩，否则会被内容撑开
  assert.match(css, /#main\s*\{[^}]*min-height:\s*0/);
  assert.match(css, /\.flow\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/);
  assert.match(css, /\.panel\s*\{[^}]*min-height:\s*0[^}]*overflow-y:\s*auto/);
  // 窄屏要降级：右栏浮层、侧栏抽屉
  assert.match(css, /max-width:\s*1024px/);
  assert.match(css, /max-width:\s*900px/);
  // 901–1024 这一档侧栏必须还占一列（列宽为 0 会把侧栏变成死区）
  const mid = css.slice(css.indexOf('max-width: 1024px'), css.indexOf('max-width: 900px'));
  assert.match(mid, /grid-template-columns:\s*var\(--mh-sidebar\)/, '1024 档的侧栏不能直接压成 0');
  // 遮罩靠 class 控制，别一边 JS 写 style、一边 CSS 写 class
  assert.match(css, /#scrim\.show\s*\{\s*display:\s*block/);
  // 桌面标题栏与 DSH 几何：40px caption + 16px 内容圆角 + 毛玻璃菜单
  assert.match(css, /--adm-titlebar:\s*40px/);
  assert.match(css, /--adm-radius:\s*16px/);
  assert.match(css, /body\.has-titlebar #frame\s*\{[^}]*height:\s*calc\(100vh - var\(--adm-titlebar\)\)/);
  assert.match(css, /body\.has-titlebar #main\s*\{[^}]*border-radius:\s*var\(--adm-radius\)/);
  assert.match(css, /\.titlebar\s*\{[^}]*-webkit-app-region:\s*drag/);
  assert.match(css, /\.tb-pop\s*\{[^}]*backdrop-filter:\s*blur/);
  assert.match(css, /\.settings-row\s*\{[^}]*border-top:\s*0\.5px/);
  // 新对话的像素艺术字 + 字标按钮
  assert.match(css, /\.hero-svg\s*\{[^}]*width:\s*min\(340px/);
  assert.match(css, /\.hero-line-2\s*\{[^}]*fill:\s*var\(--mh-accent\)/);
  assert.match(css, /\.side-brand\s*\{[^}]*cursor:\s*pointer/);
});

/* ------------------------------ 可视化：工具卡 / 工作流 / harness 配置 ------------------------------ */

test('工具卡：点标题展开收起，长输出默认收起，「放大」进右栏', async () => {
  const { elements, sources } = await boot();
  const stream = sources[0];

  const long = Array.from({ length: 20 }, (_, index) => `line ${index}`).join('\n');
  stream.emit('tool-start', { call: { id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) } });
  stream.emit('tool-result', { result: { callId: 'c1', name: 'read', content: long, isError: false } });
  await tick();

  let tool = findAll(elements['#main'], (node) => node.className === 'tool')[0];
  assert.ok(tool, '应该渲染工具卡');
  assert.equal(tool['data-open'], '0', '长输出完成后默认收起');

  findAll(tool, (node) => node.className === 'tool-head')[0].click();
  await tick();
  tool = findAll(elements['#main'], (node) => node.className === 'tool')[0];
  assert.equal(tool['data-open'], '1', '点标题后应展开');

  // 放大：完整输出进右栏，不依赖对话里展开
  findAll(tool, (node) => node.className === 'tool-zoom')[0].click();
  await tick();
  const right = flatten(elements['#rightbar']);
  assert.ok(right.includes('工具输出 · read'), `右栏应显示工具详情：${right.slice(0, 120)}`);
  assert.ok(right.includes('line 19'), '右栏应有完整内容');
});

test('任务图：角色以工作流连接，边显示产物，点角色打开 harness 与数据流转', async () => {
  const graph = {
    id: 'g1',
    brief: '演示流程',
    nodes: [
      { id: 'n1', title: '实现', profile: 'implement', instruction: '改代码', dependsOn: [], acceptance: [] },
      { id: 'n2', title: '验证', profile: 'implement', instruction: '跑测试', dependsOn: ['n1'], acceptance: [{ kind: 'cmd', cmd: 'test' }] },
      { id: 'n3', title: '审核', profile: 'implement', instruction: '只读审核', dependsOn: [], acceptance: [] },
    ],
  };
  const ledger = { inputTokens: 120, outputTokens: 30, retries: 0, steps: 2 };
  const run = {
    id: 'run_1',
    graphId: 'g1',
    brief: '演示流程',
    status: 'completed',
    nodes: [
      { nodeId: 'n1', title: '实现', profile: 'implement', status: 'passed', acceptance: [], ledger, artifact: 'n1 的确认事实（a.ts:1）' },
      { nodeId: 'n2', title: '验证', profile: 'implement', status: 'passed', acceptance: [{ passed: true, summary: 'ok' }], ledger, artifact: 'n2 的确认事实' },
      { nodeId: 'n3', title: '审核', profile: 'implement', status: 'pending', acceptance: [], ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 } },
    ],
    ledger: { inputTokens: 240, outputTokens: 60, retries: 0, steps: 4 },
  };

  const { elements } = await boot({ pathname: '/graph', graph, runs: [run] });
  const main = elements['#main'];

  assert.equal(findAll(main, (node) => node.className === 'wf-node').length, 3, '三个角色都应在画布上');
  assert.equal(findAll(main, (node) => node.className === 'wf-edge').length, 1, '依赖应画成一条连线');
  const text = flatten(main);
  assert.ok(text.includes('产物 14') || text.includes('产物'), `边应标出产物：${text.slice(0, 200)}`);
  assert.ok(text.includes('n1 的确认事实'), '角色卡应显示中间产物');

  // 点角色：右栏同时出现 harness 配置与数据流转
  const n2Card = findAll(main, (node) => node.className === 'wf-node' && flatten(node).includes('验证'))[0];
  n2Card.click();
  await tick();
  const right = flatten(elements['#rightbar']);
  assert.ok(right.includes('角色 harness'), `右栏应有 harness 配置：${right.slice(0, 160)}`);
  assert.ok(right.includes('中间数据流转'), '右栏应显示数据流转');
  assert.ok(right.includes('n1 的确认事实'), '上游产物应出现在数据流转里');
  assert.ok(right.includes('MCP 工具（按需启用）'), '角色面板应显示 MCP 工具卡片');
  assert.ok(right.includes('github__search_issues'), 'MCP 工具应能勾选启用');

  // 连线：从 n1 出发，再点 n3，边数变成 2
  const n1Card = findAll(main, (node) => node.className === 'wf-node' && flatten(node).includes('实现'))[0];
  findAll(n1Card, (node) => node.className === 'ghost-btn' && flatten(node).includes('连线'))[0].click();
  await tick();
  const n3Card = findAll(elements['#main'], (node) => node.className === 'wf-node' && flatten(node).includes('审核'))[0];
  n3Card.click();
  await tick();
  assert.equal(findAll(elements['#main'], (node) => node.className === 'wf-edge').length, 2, '新增依赖应画出第二条边');
});

test('harness 配置：Agent 页按模式显示工具与上下文', async () => {
  const { elements } = await boot({ pathname: '/editor' });
  const main = elements['#main'];

  let text = flatten(main);
  assert.ok(text.includes('Agent 配置'), `Agent 页应显示概览：${text.slice(0, 200)}`);
  assert.ok(text.includes('工具菜单'));
  assert.ok(text.includes('执行与上下文'));
  assert.ok(text.includes('标准'));

  const writeCard = findAll(main, (node) => node.className === 'tool-card' && flatten(node).includes('write'))[0];
  assert.ok(writeCard, '工具卡应列出 write');
  assert.equal(writeCard['data-on'], '1');
  writeCard.click();
  await tick();
  const after = flatten(elements['#main']);
  assert.ok(after.includes('已选 1 个'), `点卡片应更新已选数量：${after.slice(0, 200)}`);
});

test('记忆页：/memory 渲染汇总与门控，且侧栏有入口', async () => {
  const { elements } = await boot({ pathname: '/memory' });
  const main = elements['#main'];
  const text = flatten(main);
  assert.ok(text.includes('记忆库'), `应渲染记忆页标题：${text.slice(0, 200)}`);
  assert.ok(text.includes('晋升门控'), '应渲染门控区');
  assert.ok(text.includes('当前 pol_base'), '应显示当前策略');
  assert.ok(flatten(elements['#sidebar']).includes('记忆'), '侧栏应有记忆入口');
});

test('输入框下面：模式/模型/工作区三个开关，切模式会新建会话', async () => {
  const { elements, calls } = await boot();
  const main = elements['#main'];
  const text = flatten(main);

  assert.ok(text.includes('模式') && text.includes('模型') && text.includes('工作区'), `composer 下方应有三个开关：${text.slice(-400)}`);
  assert.ok(text.includes('权限') && text.includes('推理'), '权限与推理强度也在输入框下面');
  const modeSelect = findAll(main, (node) => node.tagName === 'select' && flatten(node).includes('长程任务'))[0];
  assert.ok(modeSelect, '模式选择应列出长程任务');
  modeSelect.value = 'long-horizon';
  for (const handler of modeSelect.handlers.change ?? []) handler({ target: { value: 'long-horizon' } });
  await tick(80);
  assert.ok(calls.some((call) => call === 'POST /api/sessions'), '切换模式应新建会话（模式是会话属性）');

  const permissionSelect = findAll(main, (node) => node.tagName === 'select' && flatten(node).includes('只读'))[0];
  assert.ok(permissionSelect, '权限选择应列出只读');
  permissionSelect.value = 'read-only';
  for (const handler of permissionSelect.handlers.change ?? []) handler({ target: { value: 'read-only' } });
  await tick(40);
  assert.ok(calls.some((call) => call.includes('/settings')), '权限切换应写回当前会话设置');
});

test('思考默认收起：流式思考只留一行，点开才看正文', async () => {
  const { elements, sources } = await boot();
  const stream = sources[0];
  stream.emit('reasoning', { delta: '先想一下有没有副作用' });
  stream.emit('event', { type: 'assistant/message', data: { message: { role: 'assistant', content: '好了' } } });
  await tick();

  const main = elements['#main'];
  const think = findAll(main, (node) => node.className === 'think')[0];
  assert.ok(think, '应渲染思考卡');
  assert.equal(think['data-open'], '0', '思考默认收起');
  assert.ok(flatten(think).includes('先想一下有没有副作用'), '正文仍在 DOM 里，点开就能看');
  assert.ok(flatten(think).includes('思考'));

  // 刷新后从 history.thoughts 重放，仍然默认收起
  stream.emit('history', {
    sessionId: 'sess_1', running: false,
    messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '好了' }],
    thoughts: [{ seq: 2, text: '历史里的思考' }],
  });
  await tick();
  const replay = findAll(elements['#main'], (node) => node.className === 'think')[0];
  assert.ok(replay, 'history 应重放思考卡');
  assert.equal(replay['data-open'], '0');
  assert.ok(flatten(replay).includes('历史里的思考'));
});

test('插件页：列出插件，点开关写回 API', async () => {
  const { elements, calls } = await boot();
  const nav = byText(elements['#sidebar'], 'nav-item', '插件')[0];
  assert.ok(nav, '侧栏应有插件入口');
  nav.click();
  await tick(80);

  const main = elements['#main'];
  const text = flatten(main);
  assert.ok(text.includes('Agent 预设') && text.includes('PTC 批量工具模式'), `插件页应列出插件：${text.slice(0, 300)}`);
  const toggles = findAll(main, (node) => node.className === 'plugin-switch');
  const locked = toggles[0];
  assert.equal(locked.disabled, 'disabled', '基础插件开关应禁用');
  locked.click();
  await tick(20);
  assert.ok(!calls.some((call) => call.startsWith('POST /api/plugins/presets')), '基础插件不能写开关');

  const toggle = toggles[1];
  assert.ok(toggle, '应有用户插件开关');
  toggle.click();
  await tick(40);
  assert.ok(calls.some((call) => call.startsWith('POST /api/plugins/mode-ptc')), '开关应写回插件 API');
});

test('长程任务对话：轨迹行带任务视图/角色配置，点任务视图进入工作流', async () => {
  const task = {
    sessionId: 'sess_1',
    path: '.harness/tasks/sess_1.json',
    status: 'planned',
    graph: {
      id: 'g1',
      brief: '演示',
      nodes: [
        { id: 'n1', title: '实现', profile: 'implement', instruction: 'x', dependsOn: [], acceptance: [] },
        { id: 'n2', title: '验证', profile: 'verify', instruction: 'y', dependsOn: ['n1'], acceptance: [] },
      ],
    },
  };
  const { elements } = await boot({ sessionMode: 'long-horizon', task });
  const main = elements['#main'];

  const trail = findAll(main, (node) => node.className === 'chat-trail')[0];
  assert.ok(trail, '长程任务对话应有轨迹行');
  assert.ok(flatten(trail).includes('2 个角色'), `轨迹行应显示角色数：${flatten(trail)}`);
  assert.ok(flatten(trail).includes('任务视图') && flatten(trail).includes('角色配置'));

  byText(trail, 'ghost-btn', '任务视图')[0].click();
  await tick();
  assert.equal(findAll(elements['#main'], (node) => node.className === 'wf-node').length, 2, '任务视图应画出两个角色');
});

/* ------------------------------ 桌面端：标题栏 / 菜单 / 应用内设置 ------------------------------ */

function makeDesktopBridge() {
  const calls: any[] = [];
  const config = {
    workspace: 'C:/ws',
    apiKey: '',
    baseUrl: 'https://api.deepseek.com/v1',
    model: '',
    sandbox: 'workspace-write',
    port: 0,
    nodePath: '',
  };
  return {
    calls,
    assetUrl: (name: string) => `adm-asset://local/${name}`,
    getConfig: async () => { calls.push(['getConfig']); return { ...config }; },
    saveConfig: async (next: any) => { calls.push(['saveConfig', next]); return next; },
    versions: async () => ({ app: '0.1.0', electron: '44.7.0', chrome: '152', node: '24', workspace: 'C:/ws', mock: true }),
    pickDirectory: async () => null,
    pickFile: async () => null,
    openWorkspace: async () => true,
    openLog: async () => true,
    restart: async () => true,
    about: async () => true,
    edit: async (action: string) => { calls.push(['edit', action]); return true; },
    windowControl: async (action: string) => { calls.push(['windowControl', action]); return { maximized: action === 'maximize' }; },
    windowState: async () => ({ maximized: false }),
    onWindowMaximized: () => () => {},
    onSplashStatus: () => () => {},
    quit: () => {},
  };
}

const bodyOf = (context: any) => context.document.body;
const byClass = (node: any, className: string) => findAll(node, (item) => item.className === className);
const byText = (node: any, className: string, text: string) =>
  findAll(node, (item) => item.className === className && flatten(item).includes(text));

test('桌面壳：侧栏品牌用标题图字标，标题条是 会话 / 应用 / 设置 / 编辑 + 窗口按钮', async () => {
  const bridge = makeDesktopBridge();
  const { context, elements } = await boot({ adm: bridge });
  const body = bodyOf(context);
  const sidebar = elements['#sidebar'];

  const bar = findAll(body, (node) => node.id === 'titlebar')[0];
  assert.ok(bar, '桌面端应该有标题栏');
  assert.ok(context.document.documentElement.dataset.admDesktop === '1', '应标记为桌面端');

  // 品牌在侧栏顶部（DSH 的 deepseek HARNESS 位置），用标题图裁出来的字标
  const wordmark = findAll(sidebar, (node) => node.className === 'side-wordmark')[0];
  assert.ok(wordmark, '侧栏应有字标');
  assert.equal(wordmark.src, 'adm-asset://local/wordmark.png');
  const newSession = byClass(sidebar, 'new-session')[0];
  assert.ok(newSession && flatten(newSession).includes('新会话'), '侧栏应有新会话按钮');

  const buttons = byClass(bar, 'tb-menu-btn').map((node: any) => flatten(node).trim());
  assert.deepEqual(buttons, ['会话', '应用', '设置', '编辑']);

  // 标题跟随视图
  const title = findAll(bar, (node) => node.id === 'tb-title')[0];
  assert.ok(title, '标题栏应有居中标题');

  // 自绘窗口按钮：最小化 / 最大化 / 关闭
  const controls = findAll(bar, (node: any) => typeof node.className === 'string' && node.className.split(/\s+/).includes('tb-win'));
  assert.equal(controls.length, 3);
  const minimize = findAll(bar, (node) => node.className === 'tb-win' && node.title === '最小化')[0];
  minimize.click();
  await tick();
  assert.deepEqual(bridge.calls.find((call) => call[0] === 'windowControl'), ['windowControl', 'minimize']);
  assert.ok(findAll(bar, (node) => node.id === 'tb-max')[0], '应有最大化按钮（可切换还原图标）');
});

test('标题栏菜单：编辑动作走 preload；设置打开应用内设置页并能保存', async () => {
  const bridge = makeDesktopBridge();
  const { context, elements } = await boot({ adm: bridge });
  const body = bodyOf(context);
  const main = elements['#main'];

  // 编辑 → 复制
  byText(body, 'tb-menu-btn', '编辑')[0].click();
  await tick();
  const editPop = byClass(body, 'tb-pop').pop();
  assert.ok(editPop, '点菜单应弹出浮层');
  byText(editPop, 'tb-pop-item', '复制')[0].click();
  await tick();
  assert.deepEqual(bridge.calls.find((call) => call[0] === 'edit'), ['edit', 'copy']);

  // 设置 → 应用设置（进入应用内设置页）
  byText(body, 'tb-menu-btn', '设置')[0].click();
  await tick();
  const settingsPop = byClass(body, 'tb-pop').pop();
  byText(settingsPop, 'tb-pop-item', '应用设置')[0].click();
  await tick(60);

  const text = flatten(main);
  assert.ok(text.includes('工作区目录'), `设置页应渲染工作区分组：${text.slice(0, 200)}`);
  assert.ok(text.includes('API Key'));
  assert.ok(text.includes('保存并重启'));
  assert.ok(bridge.calls.some((call) => call[0] === 'getConfig'), '设置页应读取桌面端配置');

  // 保存 → 调 saveConfig（真正重启由主进程做）
  byText(main, 'send-btn', '保存并重启')[0].click();
  await tick(60);
  const saved = bridge.calls.find((call) => call[0] === 'saveConfig');
  assert.ok(saved, '应调用 saveConfig');
  assert.equal(saved[1].workspace, 'C:/ws');
});

test('菜单：Agent 只在应用；设置只保留应用设置与关于', async () => {
  const bridge = makeDesktopBridge();
  const { context, elements } = await boot({ adm: bridge });
  const body = bodyOf(context);

  byText(body, 'tb-menu-btn', '应用')[0].click();
  await tick();
  const appPop = byClass(body, 'tb-pop').pop();
  const appItems = findAll(appPop, (node) => node.className === 'tb-pop-item').map((node) => flatten(node));
  assert.ok(appItems.some((text) => text.includes('Agent 配置')), '应用菜单应有 Agent 配置');
  assert.ok(!appItems.some((text) => text.includes('运行视图')), '未启动长程任务时不显示运行视图');

  byText(body, 'tb-menu-btn', '设置')[0].click();
  await tick();
  const settingsPop = byClass(body, 'tb-pop').pop();
  const settingsItems = findAll(settingsPop, (node) => node.className === 'tb-pop-item').map((node) => flatten(node));
  assert.equal(settingsItems.length, 2, `设置菜单只保留两项：${settingsItems.join(' / ')}`);
  assert.ok(settingsItems[0].includes('应用设置'));
  assert.ok(settingsItems[1].includes('关于'));

  const sidebarText = flatten(elements['#sidebar']);
  assert.ok(!sidebarText.includes('运行视图'), '未启动长程任务时侧栏不显示运行视图');
  assert.ok(!sidebarText.includes('编排'), '未启动长程任务时侧栏不显示编排');
  assert.equal(findAll(elements['#sidebar'], (node) => node.className === 'sidebar-foot').length, 0, '侧栏底部不再保留设置/环境入口');
});

test('浏览器模式不渲染标题栏（同一份页面要能直接开）', async () => {
  const { context } = await boot();
  const bar = findAll(bodyOf(context), (node) => node.id === 'titlebar')[0];
  assert.equal(bar, undefined, '没有 window.adm 时不应有桌面标题栏');
  assert.equal(bodyOf(context).className.includes('has-titlebar'), false);
});

test('新对话：艺术字是彩蛋，不再新建会话；字标仍新建', async () => {
  const bridge = makeDesktopBridge();
  const { elements, calls } = await boot({ adm: bridge });
  const main = elements['#main'];
  const sidebar = elements['#sidebar'];

  const hero = findAll(main, (node) => node.className === 'hero-art')[0];
  assert.ok(hero, '空对话应渲染艺术字主视觉');
  assert.ok(!flatten(hero).includes('点击开始新对话'), '艺术字下面不再显示新建提示');
  assert.equal(hero.title, '彩蛋：点八次');
  assert.ok(String(hero.innerHTML).includes('hero-svg'), '应使用点阵 SVG，而不是普通文字');
  assert.ok(String(hero.innerHTML).includes('hero-line-2'), '第二行应有独立颜色');

  // 左上角字标仍是"新对话"按钮
  const brand = findAll(sidebar, (node) => node.className === 'side-brand')[0];
  assert.equal(brand.tagName, 'button');
  assert.equal(brand.title, '新建会话');

  const before = calls.filter((call) => call === 'POST /api/sessions').length;
  hero.click();
  await tick(80);
  const after = calls.filter((call) => call === 'POST /api/sessions').length;
  assert.equal(after, before, '点艺术字不再创建新会话');
  brand.click();
  await tick(80);
  assert.equal(calls.filter((call) => call === 'POST /api/sessions').length, before + 1, '字标应创建新会话');
});

