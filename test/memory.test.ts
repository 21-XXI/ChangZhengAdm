/**
 * 记忆插件 P0：Episode 存储（fsync + 哈希链 + 崩溃恢复）、客观奖励、事件压缩。
 *
 * 这些测试只碰临时目录，不联网、不启动服务。
 */

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GENESIS_HASH, MemoryStore } from '../src/plugins/memory/store.ts';
import { LessonStore, LESSON_GENESIS } from '../src/plugins/memory/lesson-store.ts';
import { PolicyStore, BASE_POLICY_ID } from '../src/plugins/memory/policy-store.ts';
import { applyAgentPatch, DEFAULT_GATE, evaluateTrials, evaluateCanary, shouldExplore } from '../src/plugins/memory/policies.ts';
import type { GateTrial, PolicyObservation } from '../src/plugins/memory/policies.ts';
import {
  installToolArtifact,
  runContractTests,
  validateToolArtifact,
  writeToolArtifact,
} from '../src/plugins/memory/artifacts.ts';
import { failureClusters, generatePromptCandidates } from '../src/plugins/memory/generate.ts';
import { buildCapsule } from '../src/plugins/memory/capsule.ts';
import { extractLessonsFromEpisode } from '../src/plugins/memory/lessons.ts';
import { createMemoryTools } from '../src/plugins/memory/tools.ts';
import { computeReward, normalizeRatio, rewardForOutcome } from '../src/plugins/memory/reward.ts';
import {
  absorbSessionEvent,
  buildRunEpisodes,
  buildTurnEpisode,
  createTurnState,
  signatureOf,
} from '../src/plugins/memory/episode.ts';
import type { Episode, EpisodeSeed, Lesson, LessonSeed } from '../src/plugins/memory/types.ts';
import memoryPlugin from '../src/plugins/memory/index.ts';
import { MockAdapter } from '../src/plugins/core/llm/mock.ts';
import { Agent } from '../src/kernel/agent.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { ToolRegistry } from '../src/kernel/tools/registry.ts';

const root = join(process.cwd(), '.harness', 'test-memory');
mkdirSync(root, { recursive: true });

function tempRoot(): string {
  return mkdtempSync(join(root, 'mem-'));
}

function seed(overrides: Partial<EpisodeSeed> = {}): EpisodeSeed {
  return {
    episodeId: `ep_${Math.random().toString(36).slice(2, 8)}`,
    kind: 'turn',
    signature: 'sig:test',
    actions: { tools: [], steps: 1 },
    outcome: { status: 'unverified', tokens: { input: 10, output: 5 } },
    reward: {
      scalar: null,
      delta: null,
      components: { acceptance: 0, test: 0, cost: 0, violations: 0 },
      version: 'r1',
    },
    evidence: 'weak',
    learnable: false,
    ts: new Date().toISOString(),
    ...overrides,
  };
}

/* --------------------------------- 存储 --------------------------------- */

test('记忆库：追加后重新打开能读回，哈希链首尾相接', () => {
  const dir = tempRoot();
  const store = new MemoryStore({ root: dir });
  const first = store.append(seed({ episodeId: 'ep_a' }));
  const second = store.append(seed({ episodeId: 'ep_b' }));

  assert.equal(first.prevHash, GENESIS_HASH);
  assert.equal(second.prevHash, first.hash);
  store.close();

  const reopened = new MemoryStore({ root: dir });
  assert.deepEqual(reopened.list().map((episode) => episode.episodeId).sort(), ['ep_a', 'ep_b']);
  assert.equal(reopened.lastHash, second.hash);
  assert.equal(reopened.corrupted, false);
  reopened.close();
});

test('记忆库：崩溃留下的半条记录被截断，其余数据保留', () => {
  const dir = tempRoot();
  const store = new MemoryStore({ root: dir });
  store.append(seed({ episodeId: 'ep_a' }));
  store.append(seed({ episodeId: 'ep_b' }));
  store.close();

  const files = readdirSync(join(dir, 'episodes'));
  assert.equal(files.length, 1);
  const file = join(dir, 'episodes', files[0]);
  const before = readFileSync(file, 'utf8');
  // 模拟写到一半被杀：没有换行的半条 JSON
  appendFileSync(file, '{"episodeId":"ep_half","kind":"turn"', 'utf8');

  const reopened = new MemoryStore({ root: dir });
  assert.equal(reopened.list().length, 2, '半条记录不能变成 Episode');
  assert.equal(reopened.corrupted, false, '只坏尾巴不算损坏');
  assert.ok(!readFileSync(file, 'utf8').includes('ep_half'), '半条记录应被截掉');

  // 截断后还能继续追加，链继续接上
  const third = reopened.append(seed({ episodeId: 'ep_c' }));
  assert.deepEqual(readFileSync(file, 'utf8').includes('ep_c'), true);
  assert.ok(third.hash!.startsWith('sha256:'));
  reopened.close();
  assert.ok(before.length > 0);
});

test('记忆库：中间记录被篡改 → 标记损坏并拒绝继续写', () => {
  const dir = tempRoot();
  const store = new MemoryStore({ root: dir });
  store.append(seed({ episodeId: 'ep_a' }));
  store.append(seed({ episodeId: 'ep_b' }));
  store.append(seed({ episodeId: 'ep_c' }));
  store.close();

  const files = readdirSync(join(dir, 'episodes'));
  const file = join(dir, 'episodes', files[0]);
  const lines = readFileSync(file, 'utf8').split('\n');
  const tampered = JSON.parse(lines[0]) as Record<string, unknown>;
  tampered.outcome = { status: 'passed', tokens: { input: 1, output: 1 } };
  lines[0] = JSON.stringify(tampered);
  writeFileSync(file, lines.join('\n'), 'utf8');

  const reopened = new MemoryStore({ root: dir });
  assert.equal(reopened.corrupted, true);
  assert.equal(reopened.summary().corrupted, true);
  assert.throws(() => reopened.append(seed()), /MEMORY_CORRUPT|哈希链损坏/);
});

test('记忆库：summary / referenceFor 用可学习 Episode 的均值', () => {
  const dir = tempRoot();
  const store = new MemoryStore({ root: dir });
  const base = seed({ signature: 'sig:same', learnable: true, evidence: 'strong' });
  store.append({ ...base, reward: { ...base.reward, scalar: 2, delta: null } });
  store.append({ ...seed({ signature: 'sig:same', learnable: true, evidence: 'strong' }), reward: { ...base.reward, scalar: 3, delta: 1 } });
  store.append({ ...seed({ signature: 'sig:same', learnable: false }), reward: { ...base.reward, scalar: 99, delta: null } });

  const summary = store.summary();
  assert.equal(summary.total, 3);
  assert.equal(summary.strong, 2);
  assert.equal(summary.weak, 1);
  assert.equal(summary.learnable, 2);
  assert.equal(summary.meanReward, 34.667, '均分覆盖所有有分的 Episode（保留三位）');
  assert.equal(store.referenceFor('sig:same'), 2.5, '参考值只取可学习的');
  assert.equal(store.referenceFor('sig:other'), null);
  store.close();
});

/* --------------------------------- 奖励 --------------------------------- */

test('奖励：验收全过 + 测试通过 → hard floor，成本扣分但不为负', () => {
  const result = computeReward({
    acceptance: { total: 2, passed: 2 },
    tests: { ran: true, passed: true },
    tokens: { input: 1000, output: 100 },
    steps: 10,
    durationMs: 1000,
    reference: 1.5,
  });
  assert.equal(result.evidence, 'strong');
  assert.equal(result.hardFloor, true);
  assert.equal(result.learnable, true);
  assert.equal(result.components.acceptance, 3);
  assert.equal(result.components.test, 1);
  assert.ok(result.scalar !== null && result.scalar > 2.5 && result.scalar < 4);
  assert.ok(result.delta !== null && Math.abs(result.delta - (result.scalar - 1.5)) < 1e-9);
});

test('奖励：验收未过 / 违规 / 无证据 三种不可学习', () => {
  const failed = computeReward({
    acceptance: { total: 2, passed: 1 },
    tokens: { input: 10, output: 5 },
    steps: 3,
  });
  assert.equal(failed.hardFloor, false);
  assert.equal(failed.learnable, false);

  const violated = computeReward({
    acceptance: { total: 1, passed: 1 },
    approvals: { asked: 3, rejected: 1 },
    tokens: { input: 10, output: 5 },
    steps: 3,
  });
  assert.equal(violated.learnable, false, '被拒的审批是硬伤');
  assert.equal(violated.components.violations, 1);
  assert.ok(violated.scalar !== null && violated.scalar < 3);

  const weak = computeReward({ tokens: { input: 10, output: 5 }, steps: 2 });
  assert.equal(weak.scalar, null);
  assert.equal(weak.delta, null);
  assert.equal(weak.evidence, 'weak');
});

test('奖励：归一化封顶，避免一条烂账把分数拉到负无穷', () => {
  assert.equal(normalizeRatio(0), 0);
  assert.equal(normalizeRatio(0.5), 0.25);
  assert.equal(normalizeRatio(1), 0.5);
  assert.equal(normalizeRatio(99), 1);
});

/* ------------------------------- 事件压缩 ------------------------------- */

test('Episode：一个运行 → 每节点一条，验收进奖励', () => {
  const context = { referenceFor: (signature: string) => (signature.includes('impl') ? 1 : null) };
  const episodes = buildRunEpisodes(
    {
      id: 'run_x',
      status: 'completed',
      graph: { brief: '给缓存加失效时间', nodes: [{ id: 'n1', profile: 'impl' }, { id: 'n2', profile: 'verify' }] },
      nodes: [
        {
          nodeId: 'n1',
          profile: 'impl',
          status: 'passed',
          acceptance: [{ passed: true }, { passed: true }],
          ledger: { inputTokens: 100, outputTokens: 20, steps: 5, retries: 0 },
        },
        {
          nodeId: 'n2',
          profile: 'verify',
          status: 'failed',
          acceptance: [{ passed: false }],
          ledger: { inputTokens: 50, outputTokens: 10, steps: 2, retries: 1 },
        },
      ],
    },
    context,
  );

  assert.equal(episodes.length, 2);
  assert.equal(episodes[0].task?.brief, '给缓存加失效时间');
  assert.equal(episodes[0].learnable, true);
  assert.equal(episodes[0].evidence, 'strong');
  assert.ok(episodes[0].reward.delta !== null, '有参考值时应给出 Δr');
  assert.equal(episodes[1].learnable, false);
  assert.equal(episodes[1].outcome.acceptance?.passed, 0, '验收未过：0/1');
  assert.equal(episodes[1].actions.retries, 1);
});

test('Episode：会话轮次按事件累计工具/测试/token，turn/end 收尾', () => {
  const state = createTurnState({ sessionId: 's1', mode: 'standard', model: 'mock' });
  assert.equal(absorbSessionEvent(state, 'user/message', { content: '修一下缓存' }), false);
  absorbSessionEvent(state, 'assistant/message', { usage: { input: 120, output: 30 } });
  absorbSessionEvent(state, 'tool/call', { name: 'edit', arguments: JSON.stringify({ path: 'src/cache.ts' }) });
  absorbSessionEvent(state, 'tool/call', { name: 'shell', arguments: JSON.stringify({ command: 'pnpm test' }) });
  absorbSessionEvent(state, 'tool/result', { name: 'shell', isError: false, content: 'ok' });
  assert.equal(absorbSessionEvent(state, 'turn/end', { reason: { kind: 'complete' } }), true);

  const episode = buildTurnEpisode(state, { reason: { kind: 'complete' } }, { referenceFor: () => null }, Date.now() + 1000);
  assert.equal(episode.kind, 'turn');
  assert.equal(episode.evidence, 'strong', '跑过测试就算强证据');
  assert.equal(episode.outcome.tests?.passed, true);
  assert.deepEqual(episode.actions.filesChanged, ['src/cache.ts']);
  assert.ok(episode.actions.tools.includes('shell'));
  assert.equal(episode.outcome.tokens.input, 120);
  assert.equal(episode.signature, signatureOf('修一下缓存'));
});

/* --------------------------------- 插件 --------------------------------- */

function stubContext(extraServices: Record<string, unknown> = {}) {
  const routes: Array<{ method: string; path: string; handler: (req: unknown, res: unknown) => void }> = [];
  const listeners = new Map<string, Array<(event: { type: string; data: unknown }) => void>>();
  const services = new Map<string, unknown>(Object.entries(extraServices));
  const ctx = {
    id: 'memory',
    config: {},
    log() {},
    effect: (fn: () => void) => fn,
    service: (name: string) => services.get(name),
    provide: (name: string, value: unknown) => {
      services.set(name, value);
      return () => {};
    },
    tools: { register: () => () => {}, catalog: () => [] },
    prompt: { section: () => () => {}, sections: () => [] },
    modes: { register: () => () => {}, list: () => [] },
    llm: { register: () => () => {}, get: () => undefined },
    sandbox: { register: () => () => {}, get: () => undefined },
    commands: { register: () => () => {}, list: () => [] },
    web: { route: (route: typeof routes[number]) => { routes.push(route); return () => {}; }, routes: () => routes },
    presets: { register: () => () => {}, get: () => undefined },
    events: {
      on: (type: string, handler: (event: { type: string; data: unknown }) => void) => {
        listeners.set(type, [...(listeners.get(type) ?? []), handler]);
        return () => {};
      },
    },
  };
  return { ctx, routes, listeners };
}

function emit(listeners: Map<string, Array<(event: { type: string; data: unknown }) => void>>, type: string, data: unknown): void {
  for (const handler of listeners.get(type) ?? []) handler({ type, data });
}

test('插件：会话事件 → Episode；/api/memory/episodes 能读到', () => {
  const dir = tempRoot();
  const { ctx, routes, listeners } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock' });
  const store = ctx.service('memory.store') as MemoryStore;

  emit(listeners, 'session:event', { sessionId: 's1', mode: 'standard', type: 'turn/start', data: { turn: 1 } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'user/message', data: { content: '看看项目结构' } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'assistant/message', data: { usage: { input: 10, output: 2 } } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'turn/end', data: { reason: { kind: 'complete' } } });

  assert.equal(store.list().length, 1);
  assert.equal(store.list()[0].evidence, 'weak');

  const route = routes.find((item) => item.path === '/api/memory/episodes');
  assert.ok(route, '应注册 /api/memory/episodes');
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string>,
    writeHead(code: number, headers: Record<string, string>) {
      this.statusCode = code;
      this.headers = headers;
      return this;
    },
    end(text?: string) {
      this.body = text ?? '';
    },
  };
  route!.handler({ url: '/api/memory/episodes?limit=10' }, res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body) as { episodes: unknown[]; summary: { total: number } };
  assert.equal(payload.episodes.length, 1);
  assert.equal(payload.summary.total, 1);
  store.close();
});

test('插件：run:end → 每节点 Episode；弱证据不参与参考值', () => {
  const dir = tempRoot();
  const { ctx, listeners } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock' });
  const store = ctx.service('memory.store') as MemoryStore;

  emit(listeners, 'run:end', {
    run: {
      id: 'run_1',
      status: 'completed',
      graph: { brief: '修缓存', nodes: [{ id: 'n1', profile: 'impl' }] },
      nodes: [
        {
          nodeId: 'n1',
          profile: 'impl',
          status: 'passed',
          acceptance: [{ passed: true }],
          ledger: { inputTokens: 10, outputTokens: 5, steps: 3, retries: 0 },
        },
      ],
    },
  });

  const episodes = store.list();
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0].kind, 'node');
  assert.equal(episodes[0].learnable, true);
  assert.equal(store.referenceFor(episodes[0].signature), episodes[0].reward.scalar);
  store.close();
});

/* -------------------------------- P1: Lesson -------------------------------- */

function lessonSeed(overrides: Partial<LessonSeed> = {}): LessonSeed {
  return {
    kind: 'recipe',
    text: '缓存改动前先跑 pnpm test',
    signature: 'sig:x',
    appliesTo: ['src/**'],
    confidence: 0.7,
    ttlDays: 120,
    sourceEpisodes: ['ep_1'],
    ...overrides,
  };
}

test('Lesson 库：同类候选并成修订，遗忘是墓碑', () => {
  const dir = tempRoot();
  const store = new LessonStore({ root: dir });
  const first = store.append(lessonSeed());
  const second = store.append(lessonSeed({ sourceEpisodes: ['ep_2'] }));

  assert.equal(second.lessonId, first.lessonId, '同 kind+signature+text 应并成一条');
  assert.equal(second.support, 2);
  assert.ok(second.confidence > first.confidence);

  store.forget(first.lessonId);
  assert.equal(store.get(first.lessonId), null);
  store.close();

  const reopened = new LessonStore({ root: dir });
  assert.equal(reopened.get(first.lessonId), null, '墓碑重开后仍然生效');
  assert.equal(reopened.list().length, 0);
  assert.notEqual(reopened.chainHead, LESSON_GENESIS);
  reopened.close();
});

test('规则抽取：测试通过 → recipe，改动文件 → env-fact，审批拒绝 → 通用 constraint', () => {
  const state = createTurnState({ sessionId: 's_lesson' });
  absorbSessionEvent(state, 'user/message', { content: '修缓存' });
  absorbSessionEvent(state, 'tool/call', { name: 'edit', arguments: JSON.stringify({ path: 'src/cache.ts' }) });
  absorbSessionEvent(state, 'tool/call', { name: 'shell', arguments: JSON.stringify({ command: 'pnpm test' }) });
  absorbSessionEvent(state, 'tool/result', { name: 'shell', isError: false, content: 'ok' });
  const episode = buildTurnEpisode({ ...state, approvals: { asked: 2, rejected: 1 } }, { reason: { kind: 'complete' } }, { referenceFor: () => null }, Date.now() + 1000);

  const seeds = extractLessonsFromEpisode(episode);
  const recipe = seeds.find((seed) => seed.kind === 'recipe');
  assert.ok(recipe, '测试通过应提炼出做法');
  assert.match(recipe!.text, /pnpm test/);
  assert.ok(seeds.some((seed) => seed.kind === 'env-fact' && seed.appliesTo.includes('src/**')));
  const constraint = seeds.find((seed) => seed.kind === 'constraint');
  assert.equal(constraint?.signature, '*', '审批教训应该通用，不绑任务');
});

test('Capsule：按相关度注入、有字符预算、过期不注入', () => {
  const now = new Date('2026-11-25T00:00:00Z');
  const base: Lesson = {
    lessonId: 'ls_a',
    kind: 'recipe',
    text: '改缓存前先跑 pnpm test',
    signature: 'sig:x',
    appliesTo: ['src/**'],
    confidence: 0.8,
    support: 3,
    contradict: 0,
    ttlDays: 120,
    sourceEpisodes: [],
    ts: '2026-11-20T00:00:00Z',
    deleted: false,
  };
  const unrelated: Lesson = { ...base, lessonId: 'ls_b', kind: 'failure', text: '数据库迁移要备份', signature: 'sig:y' };
  const expired: Lesson = { ...base, lessonId: 'ls_c', text: '旧经验', ts: '2025-01-01T00:00:00Z' };

  const result = buildCapsule([base, unrelated, expired], { query: '缓存 test', signature: 'sig:x', now });
  assert.ok(result.text.includes('pnpm test'));
  assert.ok(!result.text.includes('数据库迁移'));
  assert.ok(!result.text.includes('旧经验'), '过期经验不注入');

  const tight = buildCapsule([base, unrelated], { query: '缓存 test', now, budgetChars: 250 });
  assert.ok(tight.chars <= 250, `预算必须生效：${tight.chars}`);
  assert.equal(buildCapsule([], { query: 'x' }).text, '');
});

test('记忆工具：search / read / forget 都走 LessonStore，不碰文件', async () => {
  const dir = tempRoot();
  const lessons = new LessonStore({ root: dir });
  const lesson = lessons.append(lessonSeed());
  const tools = createMemoryTools({ lessons });
  const ctx = { signal: new AbortController().signal, sessionId: 's', cwd: process.cwd(), callId: 'c' };

  const search = tools.find((tool) => tool.name === 'memory_search');
  assert.ok(search);
  const found = (await search!.run({ query: '缓存' }, ctx)) as { lessons: Array<{ lessonId: string }> };
  assert.equal(found.lessons.length, 1);
  assert.equal(found.lessons[0].lessonId, lesson.lessonId);

  const read = tools.find((tool) => tool.name === 'memory_read');
  const detail = (await read!.run({ lessonId: lesson.lessonId, tier: 'overview' }, ctx)) as { text: string };
  assert.match(detail.text, /pnpm test/);

  const forget = tools.find((tool) => tool.name === 'memory_forget');
  const result = (await forget!.run({ lessonId: lesson.lessonId }, ctx)) as { forgotten: boolean };
  assert.equal(result.forgotten, true);
  assert.equal(lessons.get(lesson.lessonId), null);
  lessons.close();
});

test('首轮注入：contextProvider 只在该会话第一次 turn 生效，且在 user 之前', async () => {
  const store = new SessionStore(mkdtempSync(join(root, 'mem-loop-')));
  const session = Session.create(store, { cwd: process.cwd() });
  session.append('system/message', { content: 'sys' });

  let calls = 0;
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm: new MockAdapter(() => [
      { kind: 'text', delta: 'ok' },
      { kind: 'finish', reason: 'stop' },
    ]),
    model: 'mock',
    contextProvider: ({ userMessages }) => {
      calls += 1;
      return `## 记忆\n- ${userMessages.join('|')}`;
    },
  });

  await agent.send('修缓存');
  await agent.send('再修一下');
  assert.equal(calls, 1, '第二次 turn 不应再注入');

  const events = session.events as unknown as Array<{ type: string; data: { content?: string } }>;
  const capsuleIndex = events.findIndex((event) => event.type === 'system/message' && (event.data.content ?? '').includes('## 记忆'));
  const userIndex = events.findIndex((event) => event.type === 'user/message');
  assert.ok(capsuleIndex > 0 && capsuleIndex < userIndex, '胶囊要排在 user/message 之前');
});

test('插件：turn 结束自动提炼，capsule 可注入，/api/memory/lessons 可读', () => {
  const dir = tempRoot();
  const { ctx, routes, listeners } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const lessons = ctx.service('memory.lessons') as LessonStore;

  emit(listeners, 'session:event', { sessionId: 's1', mode: 'standard', type: 'turn/start', data: { turn: 1 } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'user/message', data: { content: '修缓存' } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'tool/call', data: { name: 'shell', arguments: JSON.stringify({ command: 'pnpm test' }) } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'tool/result', data: { name: 'shell', isError: false, content: 'ok' } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'turn/end', data: { reason: { kind: 'complete' } } });

  assert.ok(lessons.list().length >= 1, 'turn 结束应自动提炼经验');
  const capsule = ctx.service('memory.capsule') as (query: string, signature?: string) => string;
  const text = capsule('修缓存', signatureOf('修缓存'));
  assert.match(text, /记忆/);
  assert.match(text, /pnpm test/);

  const route = routes.find((item) => item.path === '/api/memory/lessons');
  assert.ok(route);
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string>,
    writeHead(code: number, headers: Record<string, string>) {
      this.statusCode = code;
      this.headers = headers;
      return this;
    },
    end(body?: string) {
      this.body = body ?? '';
    },
  };
  route!.handler({ url: '/api/memory/lessons?limit=10' }, res);
  assert.equal(res.statusCode, 200);
  const payload = JSON.parse(res.body) as { lessons: Array<{ kind: string }>; total: number };
  assert.ok(payload.lessons.length >= 1);
  lessons.close();
});

/* -------------------------------- P2: 门控 -------------------------------- */

function trialSet(
  n: number,
  delta: number,
  options: { hardFloor?: boolean; currentCost?: number; candidateCost?: number } = {},
): GateTrial[] {
  return Array.from({ length: n }, (_, index) => ({
    id: `t${index}`,
    current: { reward: 1, hardFloor: true, cost: options.currentCost ?? 0 },
    candidate: { reward: 1 + delta, hardFloor: options.hardFloor ?? true, cost: options.candidateCost ?? 0 },
  }));
}

test('门控数学：样本 / 胜率 / bootstrap 下界 / 硬伤 / 成本 五道闸', () => {
  const pass = evaluateTrials(trialSet(25, 0.5));
  assert.equal(pass.pass, true);
  assert.ok(pass.bootLB > 0, `下界应为正：${pass.bootLB}`);
  assert.equal(pass.winRate, 1);
  assert.equal(pass.meanDelta, 0.5);

  assert.equal(evaluateTrials(trialSet(10, 0.5)).pass, false, '样本不足应拒绝');
  assert.equal(evaluateTrials(trialSet(25, 0)).pass, false, '没有胜率应拒绝');
  assert.equal(evaluateTrials(trialSet(25, -0.4)).bootLB < 0, true);

  const hard = evaluateTrials(trialSet(25, 0.5, { hardFloor: false }));
  assert.equal(hard.pass, false);
  assert.equal(hard.hardFloorRegressions, 25);

  const cost = evaluateTrials(trialSet(25, 0.5, { currentCost: 1, candidateCost: 2 }));
  assert.equal(cost.pass, false);
  assert.ok(cost.costRegression > DEFAULT_GATE.maxCostRegression);
});

test('策略补丁：嵌套对象合并一层，其他覆盖', () => {
  const profile = {
    model: { provider: 'deepseek', model: 'deepseek-flash' },
    tools: { include: ['read', 'write'] },
    sandbox: 'workspace-write',
    notes: 'old',
  };
  const next = applyAgentPatch(profile, {
    model: { model: 'deepseek-v4-pro' },
    tools: { include: ['read'] },
    sandbox: 'read-only',
    unknownKey: 1,
  });
  assert.equal(next.model.provider, 'deepseek', '一层合并要保留未覆盖字段');
  assert.equal(next.model.model, 'deepseek-v4-pro');
  assert.deepEqual(next.tools.include, ['read']);
  assert.equal(next.sandbox, 'read-only');
  assert.equal(next.notes, 'old', '没写的字段不能被动');
  assert.equal((next as Record<string, unknown>).unknownKey, 1);
});

test('策略与门控：候选 → 评测 → 批准晋升 → 回滚，成就是证据', () => {
  const dir = tempRoot();
  const store = new PolicyStore({ root: dir });
  assert.equal(store.current().policyId, BASE_POLICY_ID);

  const candidate = store.createCandidate({
    title: '改完先跑测试',
    why: '失败簇里最多的是没跑测试就收尾',
    specPatch: { promptSections: [{ name: 'policy.run-tests', text: '改完先跑 pnpm test 再汇报。' }] },
  });
  assert.equal(candidate.status, 'draft');
  assert.throws(() => store.approve(candidate.candidateId), /先评测/);

  const evaluated = store.evaluate(candidate.candidateId, trialSet(25, 0.4));
  assert.equal(evaluated.evaluation?.pass, true);
  assert.equal(evaluated.status, 'evaluated');

  const { policy, achievement } = store.approve(candidate.candidateId, 'tester');
  assert.equal(store.current().policyId, policy.policyId);
  assert.equal(policy.parentId, BASE_POLICY_ID);
  assert.equal(store.current().spec.promptSections?.[0].name, 'policy.run-tests');
  assert.equal(store.candidates()[0].status, 'promoted');
  assert.equal(store.achievements().length, 1);
  assert.equal(achievement.policy.from, BASE_POLICY_ID);
  assert.equal(achievement.evidence.n, 25);
  assert.equal(achievement.approvedBy, 'tester');

  const rolled = store.rollback('tester');
  assert.equal(rolled.policyId, BASE_POLICY_ID);
  assert.equal(store.current().policyId, BASE_POLICY_ID);
  assert.equal(store.achievements().length, 1, '回滚不删成就（证据留着）');

  // 评测没过 → 不能批准；拒绝要带原因
  const bad = store.createCandidate({ title: '不划算的补丁', why: '试试', specPatch: { notes: 'x' } });
  store.evaluate(bad.candidateId, trialSet(25, -0.3));
  assert.throws(() => store.approve(bad.candidateId), /未通过/);
  const rejected = store.reject(bad.candidateId, '成本上升');
  assert.equal(rejected.status, 'rejected');
  assert.equal(store.getCandidate(bad.candidateId)?.reason, '成本上升');
  store.close();
});

test('插件门控：服务 + 路由（候选/评测/批准/回滚）', async () => {
  const dir = tempRoot();
  const { ctx, routes, listeners } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const gate = ctx.service('memory.gate') as any;
  assert.ok(gate, '应注册 memory.gate 服务');

  const candidate = gate.create({
    title: '先看再改',
    why: '减少盲目编辑',
    specPatch: { promptSections: [{ name: 'policy.read-first', text: '改之前先读相关文件。' }] },
  });
  gate.evaluate(candidate.candidateId, trialSet(25, 0.2));
  const result = gate.approve(candidate.candidateId, 'tester');
  assert.equal(result.candidate.status, 'promoted');
  assert.equal(gate.current().policyId, result.policy.policyId);
  const sections = (ctx.service('memory.policy.sections') as () => Array<{ name: string }>)();
  assert.equal(sections[0].name, 'policy.read-first');

  const getRoute = routes.find((item) => item.path === '/api/gate' && item.method === 'GET');
  assert.ok(getRoute, '应注册 GET /api/gate');
  const res = {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string>,
    writeHead(code: number, headers: Record<string, string>) {
      this.statusCode = code;
      this.headers = headers;
      return this;
    },
    end(body?: string) {
      this.body = body ?? '';
    },
  };
  getRoute!.handler({ url: '/api/gate' }, res);
  const payload = JSON.parse(res.body) as { current: { policyId: string }; candidates: unknown[]; achievements: unknown[] };
  assert.equal(payload.current.policyId, result.policy.policyId);
  assert.equal(payload.achievements.length, 1);
  listeners.clear();
});

function mkRes() {
  return {
    statusCode: 0,
    body: '',
    headers: {} as Record<string, string>,
    writeHead(code: number, headers: Record<string, string>) {
      this.statusCode = code;
      this.headers = headers;
      return this;
    },
    end(body?: string) {
      this.body = body ?? '';
    },
  };
}

function fakeReq(url: string, body?: unknown) {
  return {
    url,
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(JSON.stringify(body));
    },
  };
}

test('插件门控路由：POST 创建 / 评测 / 批准 / 未评测批准被 409', async () => {
  const dir = tempRoot();
  const { ctx, routes } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const route = (method: string, path: string) => routes.find((item) => item.path === path && item.method === method)!;

  const created = mkRes();
  await route('POST', '/api/gate/candidates').handler(
    fakeReq('/api/gate/candidates', {
      title: '先读再改',
      why: '减少盲目编辑',
      specPatch: { promptSections: [{ name: 'policy.read-first', text: '改之前先读相关文件。' }] },
    }),
    created,
  );
  assert.equal(created.statusCode, 200);
  const candidate = JSON.parse(created.body) as { candidateId: string; status: string };
  assert.equal(candidate.status, 'draft');

  const early = mkRes();
  await route('POST', '/api/gate/candidates/:id/approve').handler(
    fakeReq(`/api/gate/candidates/${candidate.candidateId}/approve`, {}),
    early,
  );
  assert.equal(early.statusCode, 409, '未评测不能批准');

  const evaluated = mkRes();
  await route('POST', '/api/gate/candidates/:id/evaluate').handler(
    fakeReq(`/api/gate/candidates/${candidate.candidateId}/evaluate`, { trials: trialSet(25, 0.3) }),
    evaluated,
  );
  assert.equal(evaluated.statusCode, 200);
  assert.equal((JSON.parse(evaluated.body) as { evaluation: { pass: boolean } }).evaluation.pass, true);

  const approved = mkRes();
  await route('POST', '/api/gate/candidates/:id/approve').handler(
    fakeReq(`/api/gate/candidates/${candidate.candidateId}/approve`, { approvedBy: 'route-test' }),
    approved,
  );
  assert.equal(approved.statusCode, 200);
  const result = JSON.parse(approved.body) as { candidate: { status: string }; achievement: { approvedBy: string } };
  assert.equal(result.candidate.status, 'promoted');
  assert.equal(result.achievement.approvedBy, 'route-test');
});

/* ------------------------------ P3: 自动生成 ------------------------------ */

const GOOD_PLUGIN = `export default {
  id: 'cache-tool',
  setup(ctx) {
    ctx.tools.register({
      name: 'cache_info',
      description: '返回缓存信息',
      parameters: { type: 'object', properties: {} },
      run: async () => ({ ok: true, at: 'cache' }),
    });
  },
};
`;

function goodArtifact() {
  return {
    pluginId: 'cache-tool',
    title: '缓存信息工具',
    description: '读取缓存信息的只读工具',
    files: { 'index.ts': GOOD_PLUGIN, 'README.md': '# cache-tool\n' },
    cases: [{ name: '返回缓存信息', args: {} }],
  };
}

test('工具产物：结构校验拒绝越界路径 / 缺 index / 空用例', () => {
  assert.throws(() => validateToolArtifact({ pluginId: 'Bad', files: { 'index.ts': 'x' }, cases: [{ name: 'c', args: {} }] }), /pluginId/);
  assert.throws(() => validateToolArtifact({ pluginId: 'ok-tool', files: {}, cases: [{ name: 'c', args: {} }] }), /index\.ts|数量/);
  assert.throws(
    () => validateToolArtifact({ pluginId: 'ok-tool', files: { 'index.ts': 'x', '../evil.ts': 'y' }, cases: [{ name: 'c', args: {} }] }),
    /路径不合法/,
  );
  assert.throws(() => validateToolArtifact({ pluginId: 'ok-tool', files: { 'index.ts': 'x' }, cases: [] }), /cases/);
  const good = validateToolArtifact(goodArtifact());
  assert.equal(good.pluginId, 'cache-tool');
  assert.equal(good.cases.length, 1);
});

test('工具产物：契约测试在子进程里真的加载并跑通', () => {
  const dir = mkdtempSync(join(root, 'artifact-'));
  const workspace = mkdtempSync(join(root, 'artifact-ws-'));
  const artifact = validateToolArtifact(goodArtifact());
  writeToolArtifact(dir, artifact);
  const contract = runContractTests(artifact, dir, { workspace, timeoutMs: 20_000 });
  assert.equal(contract.ok, true, `契约测试应通过：${contract.error ?? JSON.stringify(contract.results)}`);
  assert.deepEqual(contract.toolNames, ['cache_info']);
  assert.equal(contract.results[0].ok, true);
});

test('工具产物：安装写插件目录与 plugins.json（幂等、保留其他插件）', () => {
  const workspace = mkdtempSync(join(root, 'install-ws-'));
  mkdirSync(join(workspace, '.harness'), { recursive: true });
  writeFileSync(
    join(workspace, '.harness', 'plugins.json'),
    JSON.stringify({ version: 1, plugins: [{ id: 'existing', entry: 'plugins/existing/index.ts' }] }),
    'utf8',
  );
  const artifact = validateToolArtifact(goodArtifact());
  const installed = installToolArtifact(workspace, artifact);
  assert.ok(existsSync(join(installed.dir, 'index.ts')));
  const config = JSON.parse(readFileSync(installed.configPath, 'utf8')) as { plugins: Array<{ id: string; entry: string }> };
  assert.equal(config.plugins.length, 2, '已有插件必须保留');
  assert.ok(config.plugins.some((plugin) => plugin.id === 'existing'));
  assert.ok(config.plugins.some((plugin) => plugin.id === 'cache-tool' && plugin.entry === 'plugins/cache-tool/index.ts'));

  installToolArtifact(workspace, artifact);
  const again = JSON.parse(readFileSync(installed.configPath, 'utf8')) as { plugins: Array<{ id: string }> };
  assert.equal(again.plugins.filter((plugin) => plugin.id === 'cache-tool').length, 1, '重复安装不重复登记');
});

test('自动生成：失败簇 → prompt 候选；重复生成被跳过', () => {
  const dir = tempRoot();
  const workspace = mkdtempSync(join(root, 'gen-ws-'));
  const episodes = new MemoryStore({ root: join(dir, 'memory') });
  const lessons = new LessonStore({ root: join(dir, 'memory') });
  const policies = new PolicyStore({ root: join(dir, 'memory') });

  const failureSeed = seed({
    episodeId: 'ep_fail_1',
    signature: 'sig:fail',
    kind: 'node',
    learnable: false,
    evidence: 'strong',
    outcome: {
      status: 'failed',
      acceptance: { total: 1, passed: 0 },
      failure: '验收没过：pnpm test 失败',
      tokens: { input: 10, output: 5 },
    },
  });
  episodes.append(failureSeed);
  episodes.append({ ...failureSeed, episodeId: 'ep_fail_2' });
  lessons.append({
    kind: 'failure',
    text: '改缓存前先跑 pnpm test',
    signature: 'sig:fail',
    appliesTo: ['src/**'],
    confidence: 0.7,
    ttlDays: 120,
    sourceEpisodes: ['ep_fail_1', 'ep_fail_2'],
  });

  const deps = { episodes, lessons, policies, workspace, memoryRoot: join(dir, 'memory') };
  const clusters = failureClusters(deps);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0].count, 2);

  const first = generatePromptCandidates(deps);
  assert.equal(first.created.length, 1);
  assert.match(first.created[0].specPatch.promptSections?.[0].text ?? '', /pnpm test/);
  assert.equal(first.created[0].evidenceEpisodes?.length, 2);

  const second = generatePromptCandidates(deps);
  assert.equal(second.created.length, 0);
  assert.ok(second.skipped.some((reason) => reason.includes('已有同类候选')));
  episodes.close();
  lessons.close();
  policies.close();
});

test('插件：generate 服务（无模型时工具生成明确跳过）与批准后安装', async () => {
  const dir = tempRoot();
  const { ctx } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const gate = ctx.service('memory.gate') as any;
  const routes = (ctx as any).web.routes() as Array<{ method: string; path: string; handler: (req: unknown, res: unknown) => unknown }>;

  const toolAttempt = await gate.generate('tool-plugin');
  assert.equal(toolAttempt.created.length, 0);
  assert.ok(toolAttempt.skipped.join('').includes('需要模型后端'));

  const generateRoute = routes.find((item) => item.path === '/api/gate/generate' && item.method === 'POST');
  assert.ok(generateRoute, '应注册 POST /api/gate/generate');
  const genRes = mkRes();
  await generateRoute!.handler(fakeReq('/api/gate/generate', { kind: 'tool-plugin', confirmToken: true }), genRes);
  assert.equal(genRes.statusCode, 200);
  assert.ok(JSON.parse(genRes.body).skipped.join('').includes('需要模型后端'));

  const artifact = validateToolArtifact(goodArtifact());
  const candidate = gate.create({
    kind: 'tool-plugin',
    title: '缓存信息工具',
    why: '失败簇提示需要只读缓存信息',
    specPatch: {},
    artifact,
    contract: { ok: true, toolNames: ['cache_info'], results: [{ name: '返回缓存信息', ok: true }] },
  });
  gate.evaluate(candidate.candidateId, trialSet(25, 0.3));
  const approved = gate.approve(candidate.candidateId, 'tester');
  assert.ok(approved.installed, '批准后应安装插件');
  assert.ok(existsSync(join(dir, '.harness', 'plugins', 'cache-tool', 'index.ts')));
  const config = JSON.parse(readFileSync(join(dir, '.harness', 'plugins.json'), 'utf8')) as { plugins: Array<{ id: string }> };
  assert.ok(config.plugins.some((plugin: { id: string }) => plugin.id === 'cache-tool'));
  assert.equal(approved.achievement.installedPlugin, 'cache-tool');
  assert.equal(gate.achievements()[0].installedPlugin, 'cache-tool');

  // 回滚：策略指针回退，同时卸载已安装的插件
  const rolled = gate.rollback('tester');
  assert.equal(rolled.uninstalled, 'cache-tool');
  assert.equal(existsSync(join(dir, '.harness', 'plugins', 'cache-tool')), false, '回滚应卸载插件目录');
  const afterRollback = JSON.parse(readFileSync(join(dir, '.harness', 'plugins.json'), 'utf8')) as { plugins: Array<{ id: string }> };
  assert.ok(!afterRollback.plugins.some((plugin: { id: string }) => plugin.id === 'cache-tool'), '回滚应移除插件条目');
});

/* -------------------------------- P4: 灰度 -------------------------------- */

function observation(policyId: string, reward: number, index: number, hardFloor = true): PolicyObservation {
  return {
    policyId,
    episodeId: `ep_c${index}`,
    reward,
    hardFloor,
    ts: new Date(Date.UTC(2026, 10, 25, 0, 0, index)).toISOString(),
  };
}

function findSession(predicate: (id: string) => boolean): string {
  for (let index = 0; index < 1000; index++) {
    const id = `sess_probe_${index}`;
    if (predicate(id)) return id;
  }
  throw new Error('找不到满足条件的 sessionId');
}

test('bandit：探索判定稳定、比例近似 ε', () => {
  let hits = 0;
  for (let index = 0; index < 2000; index++) {
    if (shouldExplore(`session-${index}`, 0.2)) hits += 1;
  }
  const ratio = hits / 2000;
  assert.ok(ratio > 0.12 && ratio < 0.28, `比例应接近 0.2：${ratio}`);
  assert.equal(shouldExplore('x', 0), false);
  assert.equal(shouldExplore('x', 1), true);
  assert.equal(shouldExplore('same', 0.2), shouldExplore('same', 0.2), '同一会话永远落在同一侧');
});

test('灰度裁决：样本不足 warmup、变差 rollback、够样本变好 promote', () => {
  const canary = (n: number, reward: number, hardFloor = true) =>
    Array.from({ length: n }, (_, index) => observation('p', reward, index, hardFloor));
  const stable = (n: number, reward: number) =>
    Array.from({ length: n }, (_, index) => observation('s', reward, index));

  assert.equal(evaluateCanary(canary(3, 2), stable(5, 1)).state, 'warmup');
  const bad = evaluateCanary(canary(12, 0), stable(12, 1));
  assert.equal(bad.state, 'rollback');
  assert.ok(bad.bootLB < -0.1);
  const good = evaluateCanary(canary(25, 2), stable(25, 1));
  assert.equal(good.state, 'promote');
  assert.ok(good.bootLB > 0);
  const hard = evaluateCanary(canary(12, 2, false), stable(12, 1));
  assert.equal(hard.state, 'rollback', '硬伤率上升必须回滚');
  const keep = evaluateCanary(canary(12, 1.02), stable(12, 1));
  assert.equal(keep.state, 'keep');
});

test('灰度生命周期：批准不动指针；坏指标自动回滚；好指标自动转正', () => {
  const dir = tempRoot();
  const store = new PolicyStore({ root: dir });
  const makeCandidate = (title: string) => {
    const candidate = store.createCandidate({
      title,
      why: '灰度测试',
      specPatch: { promptSections: [{ name: `policy.${title}`, text: `# ${title}` }] },
    });
    store.evaluate(candidate.candidateId, trialSet(25, 0.3));
    return candidate;
  };

  const first = makeCandidate('canary-a');
  const started = store.approveCanary(first.candidateId, 'tester', 0.5);
  assert.equal(store.current().policyId, BASE_POLICY_ID, '灰度期间 stable 指针不能动');
  assert.equal(store.canary()?.policyId, started.policy.policyId);

  const stableSession = findSession((id) => !shouldExplore(id, 0.5));
  const canarySession = findSession((id) => shouldExplore(id, 0.5));
  assert.equal(store.selectPolicy(stableSession).explored, false);
  assert.equal(store.selectPolicy(canarySession).explored, true);

  // stable 先积累 12 条 1 分；canary 12 条 0 分 → 自动回滚
  for (let index = 0; index < 12; index++) {
    store.observeEpisode({ sessionId: stableSession, episodeId: `stable_${index}`, reward: { scalar: 1 }, learnable: true, outcome: { status: 'unverified' } });
  }
  let verdict = null;
  for (let index = 0; index < 12; index++) {
    const current = store.observeEpisode({ sessionId: canarySession, episodeId: `canary_${index}`, reward: { scalar: 0 }, learnable: true, outcome: { status: 'unverified' } });
    if (current) verdict = current;
  }
  assert.equal(store.canary(), null, '变差应自动回滚');
  assert.equal(store.current().policyId, BASE_POLICY_ID);
  assert.equal(verdict?.state, 'rollback', `第 10 条样本应触发回滚：${verdict?.state}`);

  // 好指标：新候选灰度后转正
  const second = makeCandidate('canary-b');
  const started2 = store.approveCanary(second.candidateId, 'tester', 0.5);
  const stableSession2 = findSession((id) => !shouldExplore(id, 0.5) && id !== stableSession);
  const canarySession2 = findSession((id) => shouldExplore(id, 0.5) && id !== canarySession);
  store.selectPolicy(stableSession2);
  store.selectPolicy(canarySession2);
  for (let index = 0; index < 25; index++) {
    store.observeEpisode({ sessionId: stableSession2, episodeId: `stable2_${index}`, reward: { scalar: 1 }, learnable: true, outcome: { status: 'unverified' } });
  }
  for (let index = 0; index < 25; index++) {
    store.observeEpisode({ sessionId: canarySession2, episodeId: `canary2_${index}`, reward: { scalar: 2 }, learnable: true, outcome: { status: 'unverified' } });
  }
  assert.equal(store.canary(), null, '够样本且变好应自动转正');
  assert.equal(store.current().policyId, started2.policy.policyId);
  assert.equal(store.achievements().length, 1, '转正才写成就');
  store.close();
});

test('插件：灰度服务的会话级 specFor 与转正/回滚路由', async () => {
  const dir = tempRoot();
  const { ctx, routes } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const gate = ctx.service('memory.gate') as any;
  const specFor = ctx.service('memory.policy.specFor') as (sessionId: string) => { policyId: string; explored: boolean; spec: { promptSections?: Array<{ name: string }> } };
  const applyAgentFor = ctx.service('memory.policy.applyAgentFor') as (
    sessionId: string,
    mode: string,
    profile: Record<string, unknown>,
  ) => Record<string, unknown>;

  const candidate = gate.create({
    title: '灰度补丁',
    why: '验证分流',
    specPatch: {
      promptSections: [{ name: 'policy.canary', text: '# 灰度提示' }],
      agentPatches: { standard: { model: { provider: 'mock', model: 'canary-model' }, tools: { include: ['read'] } } },
    },
  });
  gate.evaluate(candidate.candidateId, trialSet(25, 0.3));
  gate.approve(candidate.candidateId, 'tester', { canary: true, ratio: 0.5 });
  assert.ok(gate.canary(), '应进入灰度');

  const explore = findSession((id) => shouldExplore(id, 0.5));
  const stable = findSession((id) => !shouldExplore(id, 0.5));
  const exploredSpec = specFor(explore);
  assert.equal(exploredSpec.explored, true);
  assert.equal(exploredSpec.spec.promptSections?.[0].name, 'policy.canary');
  assert.equal(specFor(stable).explored, false);

  const baseProfile = { model: { provider: 'mock', model: 'base-model' }, tools: { include: ['read', 'shell'] } };
  const exploredProfile = applyAgentFor(explore, 'standard', baseProfile) as { model: { model: string }; tools: { include: string[] } };
  assert.equal(exploredProfile.model.model, 'canary-model', '灰度会话要用补丁后的模型');
  assert.deepEqual(exploredProfile.tools.include, ['read'], '灰度会话要用补丁后的工具菜单');
  const stableProfile = applyAgentFor(stable, 'standard', baseProfile) as { model: { model: string } };
  assert.equal(stableProfile.model.model, 'base-model');
  assert.equal(baseProfile.model.model, 'base-model', '补丁不能改到基础配置本身');

  const policyRoute = routes.find((item) => item.path === '/api/policy' && item.method === 'GET');
  assert.ok(policyRoute, '应注册 GET /api/policy');
  const res = mkRes();
  policyRoute!.handler({ url: '/api/policy' }, res);
  const payload = JSON.parse(res.body) as { current: { policyId: string }; canary: { policyId: string } };
  assert.equal(payload.current.policyId, BASE_POLICY_ID);
  assert.equal(payload.canary.policyId, gate.canary().policyId);

  const promoteRoute = routes.find((item) => item.path === '/api/policy/promote-canary' && item.method === 'POST');
  assert.ok(promoteRoute);
  const promoted = mkRes();
  await promoteRoute!.handler(fakeReq('/api/policy/promote-canary', { by: 'route-test' }), promoted);
  assert.equal(promoted.statusCode, 200);
  assert.equal(gate.canary(), null);
  assert.equal(gate.current().policyId, JSON.parse(promoted.body).policy.policyId);
});

/* ----------------------------- 归档学习 token 审批 ----------------------------- */

test('bench → trials 路由：从 run 文件生成 trials 并评测', async () => {
  const dir = tempRoot();
  const { ctx, routes } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'rules' });
  const gate = ctx.service('memory.gate') as any;
  const runsDir = join(dir, '.harness', 'runs');
  mkdirSync(runsDir, { recursive: true });
  const makeRun = (id: string, status: 'passed' | 'failed') => ({
    id,
    graphId: 'g',
    brief: 'b',
    status: 'completed',
    kind: 'orchestrated',
    startedAt: '2026-01-01T00:00:00.000Z',
    ledger: { inputTokens: 0, outputTokens: 0, retries: 0, steps: 0 },
    nodes: [
      {
        nodeId: 'n1',
        title: '一',
        profile: 'p',
        status,
        acceptance: [],
        ledger: { inputTokens: 1, outputTokens: 1, retries: 0, steps: 2 },
      },
    ],
  });
  writeFileSync(join(runsDir, 'run_c.json'), JSON.stringify(makeRun('run_c', 'failed')), 'utf8');
  writeFileSync(join(runsDir, 'run_d.json'), JSON.stringify(makeRun('run_d', 'passed')), 'utf8');
  const candidate = gate.create({
    title: '对照补丁',
    why: 'bench 对照',
    specPatch: { promptSections: [{ name: 'policy.bench', text: '# bench' }] },
  });

  const route = routes.find((item) => item.path === '/api/gate/trials/from-runs' && item.method === 'POST')!;
  assert.ok(route, '应注册 bench→trials 路由');
  const res = mkRes();
  await route.handler(
    fakeReq('/api/gate/trials/from-runs', {
      pairs: [{ currentRunId: 'run_c', candidateRunId: 'run_d' }],
      candidateId: candidate.candidateId,
    }),
    res,
  );
  assert.equal(res.statusCode, 200, res.body);
  const payload = JSON.parse(res.body) as { trials: unknown[]; evaluation?: unknown };
  assert.equal(payload.trials.length, 1);
  assert.ok(payload.evaluation, '带 candidateId 时应直接评测');
});

test('归档学习设置：默认关闭；开启必须带 confirmToken，关闭不需要', async () => {
  const dir = tempRoot();
  const { ctx, routes } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock' });
  const route = (method: string, path: string) => routes.find((item) => item.path === path && item.method === method)!;

  const initial = mkRes();
  await route('GET', '/api/memory/settings').handler(fakeReq('/api/memory/settings'), initial);
  assert.equal(JSON.parse(initial.body).modelLearning, false, '默认不允许花 token');

  const denied = mkRes();
  await route('POST', '/api/memory/settings').handler(
    fakeReq('/api/memory/settings', { modelLearning: true }),
    denied,
  );
  assert.equal(denied.statusCode, 409);
  assert.equal(JSON.parse(denied.body).code, 'TOKEN_APPROVAL_REQUIRED');

  const approved = mkRes();
  await route('POST', '/api/memory/settings').handler(
    fakeReq('/api/memory/settings', { modelLearning: true, confirmToken: true }),
    approved,
  );
  assert.equal(approved.statusCode, 200);
  const after = mkRes();
  await route('GET', '/api/memory/settings').handler(fakeReq('/api/memory/settings'), after);
  assert.equal(JSON.parse(after.body).modelLearning, true, '批准后要持久化');

  const disabled = mkRes();
  await route('POST', '/api/memory/settings').handler(
    fakeReq('/api/memory/settings', { modelLearning: false }),
    disabled,
  );
  assert.equal(disabled.statusCode, 200, '关闭不应再要确认');
});

test('生成候选：没有 confirmToken 直接 409；确认后恢复', async () => {
  const dir = tempRoot();
  const { ctx, routes } = stubContext();
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock' });
  const route = routes.find((item) => item.path === '/api/gate/generate')!;

  const denied = mkRes();
  await route.handler(fakeReq('/api/gate/generate', { kind: 'prompt' }), denied);
  assert.equal(denied.statusCode, 409);
  assert.equal(JSON.parse(denied.body).code, 'TOKEN_APPROVAL_REQUIRED');

  const approved = mkRes();
  await route.handler(fakeReq('/api/gate/generate', { kind: 'prompt', confirmToken: true }), approved);
  assert.equal(approved.statusCode, 200);
});

test('归档学习：未批准时后台不会创建模型适配器', async () => {
  const dir = tempRoot();
  let factoryCalls = 0;
  const { ctx, listeners } = stubContext({
    'llm.create': () => {
      factoryCalls += 1;
      return new MockAdapter(() => []);
    },
  });
  memoryPlugin.setup(ctx as never, { cwd: dir, model: 'mock', extract: 'auto' });

  emit(listeners, 'session:event', { sessionId: 's1', mode: 'standard', type: 'turn/start', data: { turn: 1 } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'user/message', data: { content: '修缓存' } });
  emit(listeners, 'session:event', { sessionId: 's1', type: 'turn/end', data: { reason: { kind: 'complete' } } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(factoryCalls, 0, '没批准就不能调用模型');
});
