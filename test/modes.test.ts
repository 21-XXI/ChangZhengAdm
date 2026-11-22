/**
 * 工作模式：模式规格、提示词、CLI/Web 的接线。
 *
 * 三条断言对应三种漂移：
 * - 模式清单与 UI 用的 catalog 不一致（界面少一个模式）；
 * - 模式提示词没进系统提示词（选了长程任务却还是单 agent 的工作方式）；
 * - HTTP 层不认识模式（新建会话永远 standard）。
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Agent } from '../src/kernel/agent.ts';
import { buildSystemPrompt, buildSections } from '../src/kernel/prompt/sections.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { ToolRegistry } from '../src/kernel/tools/registry.ts';
import { ensureWorkspace } from '../src/kernel/workspace.ts';
import {
  MODES,
  MODE_IDS,
  findMode,
  modeAddsTools,
  modeCatalog,
  modeLabel,
  modeSections,
  parseMode,
  requireMode,
} from '../src/plugins/workflow/modes/modes.ts';
import { WebServer } from '../src/plugins/web/server.ts';

const root = join(process.cwd(), '.harness', 'test-modes');
mkdirSync(root, { recursive: true });

test('三种模式：id、标签、驱动方式、工具增量都齐全', () => {
  assert.deepEqual(MODE_IDS, ['standard', 'long-horizon', 'ptc']);
  assert.equal(MODES.length, 3);

  const byId = new Map(MODES.map((mode) => [mode.id, mode]));
  assert.equal(byId.get('standard')!.driver, 'agent');
  assert.equal(byId.get('long-horizon')!.driver, 'orchestrator');
  assert.equal(byId.get('long-horizon')!.requiresProfiles, false, '内建默认角色，不再强制 --profile');
  assert.equal(byId.get('ptc')!.driver, 'agent');
  assert.deepEqual(modeAddsTools('ptc'), ['ptc']);
  assert.deepEqual(modeAddsTools('standard'), []);

  for (const mode of MODES) {
    assert.ok(mode.label && mode.badge && mode.tagline && mode.whenToUse);
    assert.ok(mode.whenToUse.length > 10);
  }

  assert.equal(modeLabel('long-horizon'), '长程任务');
  assert.equal(modeLabel(undefined), '标准模式');
});

test('模式提示词：长程任务说清系统 agent / task_plan / 账本，PTC 说清批量与限制', () => {
  const long = findMode('long-horizon')!.prompt;
  assert.match(long, /系统 agent/);
  assert.match(long, /对齐/);
  assert.match(long, /task_plan/);
  assert.match(long, /task_run/);
  assert.match(long, /账本/);
  assert.match(long, /不设 token 上下限/);
  assert.match(long, /任务视图/);

  const ptc = findMode('ptc')!.prompt;
  assert.match(ptc, /tools\./);
  assert.match(ptc, /return/);
  assert.match(ptc, /64 次/);

  assert.equal(findMode('standard')!.prompt, '', '标准模式不追加提示词，保持原前缀不变');
});

test('模式提示词进系统提示词：稳定前缀 + order 5；标准模式与原提示词一致', () => {
  const base = {
    cwd: process.cwd(),
    model: 'mock',
    toolNames: ['read'],
    sessionCreatedAt: '2026-01-01T00:00:00.000Z',
  };
  const standard = buildSystemPrompt(base);
  const withStandardSections = buildSystemPrompt({ ...base, extraSections: modeSections('standard') });
  assert.equal(withStandardSections, standard);

  const long = buildSystemPrompt({ ...base, extraSections: modeSections('long-horizon') });
  assert.notEqual(long, standard);
  assert.match(long, /长程任务/);
  assert.match(long, /编排者/);
  // 同样的输入必须产出同样的前缀（否则缓存每轮作废）
  assert.equal(long, buildSystemPrompt({ ...base, extraSections: modeSections('long-horizon') }));

  const sections = buildSections({ ...base, extraSections: modeSections('ptc') });
  const mode = sections.find((section) => section.name === 'mode-ptc');
  assert.ok(mode);
  assert.equal(mode.order, 5);
});

test('解析：宽松解析回退 standard，严格解析报可读错误', () => {
  assert.equal(parseMode('long-horizon'), 'long-horizon');
  assert.equal(parseMode('nope'), 'standard');
  assert.equal(parseMode(undefined, 'ptc'), 'ptc');
  assert.throws(() => requireMode('nope'), /未知工作模式/);
  assert.throws(() => requireMode('nope'), /standard \| long-horizon \| ptc/);
});

test('catalog 不含提示词全文，但包含界面要用的字段', () => {
  const catalog = modeCatalog();
  assert.equal(catalog.length, 3);
  for (const entry of catalog) {
    assert.equal('prompt' in entry, false);
    assert.ok(entry.id && entry.label && entry.badge && entry.tagline && entry.whenToUse);
  }
});

test('Web：/api/modes、/api/workspace、按模式建会话', async () => {
  const dir = mkdtempSync(join(root, 'web-'));
  const workspace = ensureWorkspace(dir);
  const store = new SessionStore(join(dir, '.harness', 'sessions'));
  const server = new WebServer({
    cwd: workspace.path,
    workspace,
    store,
    model: 'mock',
    defaultMode: 'standard',
    runtimeFactory: (session, ui) =>
      new Agent({
        session,
        registry: new ToolRegistry(),
        llm: new MockAdapter(() => [
          { kind: 'text', delta: 'ok' },
          { kind: 'finish', reason: 'stop' },
        ]),
        model: 'mock',
        hooks: ui.hooks,
      }),
  });
  const { url } = await server.listen();
  try {
    const modes = (await (await fetch(`${url}/api/modes`)).json()) as { modes: Array<{ id: string }>; defaultMode: string };
    assert.deepEqual(modes.modes.map((mode) => mode.id), MODE_IDS);
    assert.equal(modes.defaultMode, 'standard');

    const workspacePayload = (await (await fetch(`${url}/api/workspace`)).json()) as { workspace: { id: string } };
    assert.equal(workspacePayload.workspace.id, workspace.id);

    const created = await fetch(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'ptc' }),
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as { id: string; mode: string };
    assert.equal(body.mode, 'ptc');

    const listed = (await (await fetch(`${url}/api/sessions`)).json()) as {
      sessions: Array<{ id: string; mode: string }>;
    };
    assert.equal(listed.sessions.find((session) => session.id === body.id)?.mode, 'ptc');

    // 编排器派生的节点会话不进侧栏（但仍可审计）
    const internal = Session.create(store, { cwd: workspace.path, model: 'mock', internal: true, parentSessionId: body.id });
    internal.append('user/message', { content: '节点任务' });
    internal.flush(true);
    const listedAgain = (await (await fetch(`${url}/api/sessions`)).json()) as { sessions: Array<{ id: string }> };
    assert.equal(listedAgain.sessions.some((session) => session.id === internal.id), false);

    const invalid = await fetch(`${url}/api/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'nope' }),
    });
    assert.equal(invalid.status, 400);
    assert.match(((await invalid.json()) as { error: string }).error, /未知工作模式/);
  } finally {
    await server.close();
  }
});

