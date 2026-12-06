/**
 * 记忆插件：Episode 归档 → 客观奖励 → Lesson 抽取 → Capsule 注入 + 记忆工具。
 *
 * 设计见 docs/memory-rl.md。当前实现到 P1：
 * - P0：事件接线、Episode 存储（fsync + 哈希链）、奖励、只读 API
 * - P1：规则/模型抽取 Lesson、按查询生成 Capsule、memory_search / read / forget
 *
 * 不做（后续）：Gate A/B/C、工具插件生成、成就卡渲染。
 *
 * 插件契约：不新增 session event type；只订阅插件总线事件，通过 service 暴露能力。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessPlugin, PluginContext } from '../../kernel/plugin/types.ts';
import type { PromptSection } from '../../kernel/prompt/sections.ts';
import { HarnessError } from '../../kernel/ids.ts';
import { IndexStore } from '../../kernel/indexdb.ts';
import { MemoryStore } from './store.ts';
import { LessonStore } from './lesson-store.ts';
import {
  absorbSessionEvent,
  buildRunEpisodes,
  buildTurnEpisode,
  createTurnState,
} from './episode.ts';
import type { RunLike, SessionEventPayload, TurnEndPayload, TurnState } from './episode.ts';
import type { Episode, EpisodeFilter, Lesson, LessonKind } from './types.ts';
import { buildCapsule } from './capsule.ts';
import { extractLessonsFromEpisode, extractLessonsWithModel, scoreLesson } from './lessons.ts';
import type { LlmLike } from './lessons.ts';
import { createMemoryTools } from './tools.ts';
import { FeedbackStore } from './feedback.ts';
import { PolicyStore } from './policy-store.ts';
import { applyAgentPatch, DEFAULT_GATE } from './policies.ts';
import type { GateThresholds, GateTrial, CandidateKind, CanaryThresholds } from './policies.ts';
import { generatePromptCandidates, generatePromptCandidatesWithModel, generateToolCandidate } from './generate.ts';
import { installToolArtifact, uninstallToolArtifact } from './artifacts.ts';
import { trialsFromRunPairs } from './trials.ts';
import { CardStore } from './cards.ts';

export interface MemoryPluginConfig {
  /** 工作区路径；由 composition root 注入 */
  cwd?: string;
  /** 仅用于记录与抽取，不参与筛选 */
  model?: string;
  sandbox?: string;
  /** rules=只用规则；llm=优先模型；auto=有可用后端时用模型（仍需 modelLearning 批准） */
  extract?: 'auto' | 'rules' | 'llm';
  /** 归档学习是否允许消耗模型 token；缺省 false，需要用户在 Web/配置里显式批准 */
  modelLearning?: boolean;
  /** Episode 保留天数；超过后移到 archive/（默认 90，0 表示不归档） */
  episodeRetentionDays?: number;
  /** SQLite 索引路径（默认 <cwd>/.harness/index.sqlite） */
  indexPath?: string;
  /** Capsule 字符预算，默认 6000（≈1.5k token） */
  capsuleChars?: number;
  /** 晋升闸阈值覆盖（默认见 docs/memory-rl.md §5） */
  gate?: Partial<GateThresholds>;
  /** 灰度阈值覆盖（样本/下界/硬伤率） */
  canary?: Partial<CanaryThresholds>;
}

type LlmFactory = (options: { mock: boolean }, profile?: unknown) => LlmLike;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) throw new HarnessError('BODY_TOO_LARGE', `请求体超过上限：${maxBytes} 字节`);
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch {
    throw new HarnessError('INVALID_JSON', '请求体不是合法 JSON');
  }
}

function lessonView(lesson: Lesson, query: string): Record<string, unknown> {
  return {
    lessonId: lesson.lessonId,
    kind: lesson.kind,
    text: lesson.text,
    signature: lesson.signature,
    appliesTo: lesson.appliesTo,
    confidence: lesson.confidence,
    support: lesson.support,
    sourceEpisodes: lesson.sourceEpisodes,
    ts: lesson.ts,
    score: Math.round(scoreLesson(lesson, query) * 1000) / 1000,
  };
}

export default {
  id: 'memory',
  setup(ctx: PluginContext, config: Record<string, unknown>) {
    const options = config as MemoryPluginConfig;
    const cwd = options.cwd ?? process.env.HARNESS_WORKSPACE ?? process.cwd();
    const root = join(cwd, '.harness', 'memory');
    const settingsFile = join(root, 'settings.json');
    // 卡册是应用级收藏：桌面端把 HARNESS_DATA_DIR 指到 %APPDATA%/ChangZheng ADM，
    // 这里落到 data/cards.json；纯 CLI 没有该环境变量时仍退化为工作区内存目录。
    const cardsRoot = process.env.HARNESS_DATA_DIR ? join(process.env.HARNESS_DATA_DIR, 'data') : root;
    mkdirSync(cardsRoot, { recursive: true });
    const legacyCards = join(root, 'cards.json');
    if (!existsSync(join(cardsRoot, 'cards.json')) && existsSync(legacyCards)) {
      copyFileSync(legacyCards, join(cardsRoot, 'cards.json'));
    }
    const cards = new CardStore({ root: cardsRoot });

    /** 归档学习的 token 批准状态：文件优先，其次插件配置；缺省拒绝 */
    const readLearningSettings = (): boolean | null => {
      try {
        const parsed = JSON.parse(readFileSync(settingsFile, 'utf8')) as { modelLearning?: unknown };
        return typeof parsed.modelLearning === 'boolean' ? parsed.modelLearning : null;
      } catch {
        return null;
      }
    };
    const writeLearningSettings = (value: boolean): void => {
      mkdirSync(root, { recursive: true });
      writeFileSync(settingsFile, `${JSON.stringify({ modelLearning: value }, null, 2)}\n`, 'utf8');
    };
    const modelLearningAllowed = (): boolean => readLearningSettings() ?? options.modelLearning === true;

    const index = new IndexStore(options.indexPath ?? join(cwd, '.harness', 'index.sqlite'));
    ctx.provide('memory.index', index);
    ctx.effect(() => index.close());

    const store = new MemoryStore({
      root,
      index,
      retentionDays: options.episodeRetentionDays
        ?? (process.env.HARNESS_MEMORY_RETENTION_DAYS !== undefined
          ? Number(process.env.HARNESS_MEMORY_RETENTION_DAYS)
          : 90),
    });
    const lessons = new LessonStore({ root, index });
    const feedback = new FeedbackStore({ root });
    ctx.provide('memory.feedback', feedback);
    ctx.effect(() => feedback.close());
    // 索引是派生的：空库时从 JSONL 重建（只重建活动分段/未删除 Lesson）
    if (index.episodeCount() === 0) {
      for (const episode of store.list({ limit: 1000 })) index.upsertEpisode(episode);
    }
    if (index.lessonCount() === 0) {
      for (const lesson of lessons.list({ limit: 1000 })) index.upsertLesson(lesson);
    }
    ctx.provide('memory.store', store);
    ctx.provide('memory.lessons', lessons);
    ctx.effect(() => {
      store.close();
      lessons.close();
    });

    const buildContext = {
      referenceFor: (signature: string) => store.referenceFor(signature),
      model: options.model,
      sandbox: options.sandbox,
    };

    /* ------------------------------ Lesson 抽取 ------------------------------ */

    const llmFactory = ctx.service<LlmFactory>('llm.create');
    let modelAdapter: LlmLike | null = null;
    const extractMode = options.extract ?? 'auto';

    const tryModel = (force = false): LlmLike | null => {
      if (extractMode === 'rules' || !llmFactory) return null;
      // 后台归档学习必须经用户批准；显式生成（force=true）由 API 的 confirmToken 把关
      if (!force && !modelLearningAllowed()) return null;
      if (modelAdapter) return modelAdapter;
      try {
        modelAdapter = llmFactory({ mock: false });
        return modelAdapter;
      } catch {
        return null; // 没有 key：安静退回规则
      }
    };
    if (extractMode !== 'rules' && !modelLearningAllowed()) {
      ctx.log('归档学习：模型提炼未启用（需要用户批准 token；Web 记忆页可开启）');
    }

    const learn = (episode: Episode): void => {
      try {
        const seeds = extractLessonsFromEpisode(episode);
        for (const seed of seeds) lessons.append(seed);
        if (seeds.length > 0) cards.draw('learn', 0.2);
      } catch (error) {
        ctx.log(`Lesson 写入失败：${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (extractMode === 'rules') return;
      const adapter = tryModel();
      if (!adapter || !options.model) return;
      // 模型提炼不阻塞会话：Episode 已落盘，Lesson 稍后追加
      void extractLessonsWithModel(adapter, options.model, episode)
        .then((seeds) => {
          for (const seed of seeds) lessons.append(seed);
        })
        .catch((error) => {
          ctx.log(`模型抽取失败：${error instanceof Error ? error.message : String(error)}`);
        });
    };

    /* ------------------------------ 事件接线 ------------------------------ */

    const turns = new Map<string, TurnState>();
    const MAX_OPEN_TURNS = 64;

    const pruneTurns = () => {
      if (turns.size <= MAX_OPEN_TURNS) return;
      const oldest = [...turns.entries()].sort((a, b) => a[1].startedAtMs - b[1].startedAtMs);
      for (const [id] of oldest.slice(0, turns.size - MAX_OPEN_TURNS)) turns.delete(id);
    };

    ctx.events.on('session:event', (event) => {
      const payload = event.data as SessionEventPayload | undefined;
      if (!payload || typeof payload.sessionId !== 'string' || typeof payload.type !== 'string') return;

      if (payload.type === 'turn/start') {
        turns.set(payload.sessionId, createTurnState(payload));
        pruneTurns();
        return;
      }

      const state = turns.get(payload.sessionId) ?? createTurnState(payload);
      const ended = absorbSessionEvent(state, payload.type, payload.data);
      if (!ended) {
        turns.set(payload.sessionId, state);
        return;
      }

      turns.delete(payload.sessionId);
      try {
        const episode = store.append(buildTurnEpisode(state, (payload.data ?? {}) as TurnEndPayload, buildContext));
        learn(episode);
        policies.observeEpisode(episode);
      } catch (error) {
        ctx.log(`Episode 写入失败：${error instanceof Error ? error.message : String(error)}`);
      }
    });

    ctx.events.on('approval:decision', (event) => {
      const payload = event.data as { sessionId?: string; outcome?: string } | undefined;
      const state = payload?.sessionId ? turns.get(payload.sessionId) : undefined;
      if (!state) return;
      state.approvals.asked += 1;
      if (payload?.outcome !== 'allowed-once') state.approvals.rejected += 1;
    });

    ctx.events.on('run:end', (event) => {
      const payload = event.data as { run?: RunLike } | undefined;
      const run = payload?.run;
      if (!run || !Array.isArray(run.nodes)) return;
      try {
        // 先整体算参考值，再逐条追加：否则同一批 Episode 会互相成为参照
        const seeds = buildRunEpisodes(run, buildContext);
        for (const seed of seeds) {
          const episode = store.append(seed);
          learn(episode);
          policies.observeEpisode(episode);
        }
      } catch (error) {
        ctx.log(`运行 Episode 写入失败：${error instanceof Error ? error.message : String(error)}`);
      }
    });

    /* ------------------------------ Capsule 注入 ------------------------------ */

    ctx.provide('memory.capsule', (query: string, signature?: string): string => {
      const text = (query ?? '').trim();
      if (!text) return '';
      const candidates = lessons.list({ limit: 200 });
      return buildCapsule(candidates, {
        query: text,
        signature,
        budgetChars: options.capsuleChars ?? 6000,
        signalFor: (episodeId) => feedback.signalFor(episodeId),
      }).text;
    });

    /* ------------------------------ 记忆工具 ------------------------------ */

    const tools = createMemoryTools({ lessons });
    for (const tool of tools) ctx.tools.register(tool);
    ctx.provide('memory.tools', tools);

    /* ------------------------------ 策略与门控 ------------------------------ */

    const policies = new PolicyStore({ root, canary: options.canary });
    ctx.effect(() => policies.close());
    const thresholds: GateThresholds = { ...DEFAULT_GATE, ...(options.gate ?? {}) };
    const specNow = () => policies.current().spec;

    ctx.provide('memory.policy.spec', specNow);
    ctx.provide('memory.policy.sections', (): PromptSection[] =>
      (specNow().promptSections ?? []).map((section) => ({
        name: section.name,
        order: section.order ?? 90,
        text: section.text,
      })));
    ctx.provide('memory.policy.applyAgent', (mode: string, profile: Record<string, unknown>) =>
      applyAgentPatch(profile, specNow().agentPatches?.[mode]));

    const gate = {
      current: () => {
        const policy = policies.current();
        return {
          policyId: policy.policyId,
          parentId: policy.parentId,
          spec: policy.spec,
          createdAt: policy.createdAt,
        };
      },
      candidates: () => policies.candidates(),
      achievements: () => policies.achievements(),
      thresholds,
      create: (input: { kind?: string; title: string; why: string; specPatch: unknown; evidenceEpisodes?: string[]; artifact?: unknown; contract?: unknown }) =>
        policies.createCandidate({
          kind: input.kind as CandidateKind | undefined,
          title: input.title,
          why: input.why,
          specPatch: input.specPatch,
          evidenceEpisodes: input.evidenceEpisodes,
          artifact: input.artifact as never,
          contract: input.contract as never,
        }),
      evaluate: (candidateId: string, trials: GateTrial[]) => policies.evaluate(candidateId, trials, thresholds),
      approve: (candidateId: string, approvedBy?: string, options2: { canary?: boolean; ratio?: number } = {}) => {
        if (options2.canary) {
          return policies.approveCanary(candidateId, approvedBy ?? 'user', options2.ratio ?? 0.2);
        }
        const result = policies.approve(candidateId, approvedBy ?? 'user');
        const installed = result.candidate.artifact ? installToolArtifact(cwd, result.candidate.artifact) : undefined;
        return { ...result, installed };
      },
      reject: (candidateId: string, reason: string, by?: string) => policies.reject(candidateId, reason, by ?? 'user'),
      rollback: (by?: string) => {
        const current = policies.current();
        const currentCandidate = current.candidateId ? policies.getCandidate(current.candidateId) : null;
        const parent = policies.rollback(by ?? 'user');
        let uninstalled: string | undefined;
        let reinstalled: string | undefined;
        // 回滚要同时对账实际安装的插件：卸掉当前策略的，装回父策略的
        try {
          if (currentCandidate?.artifact?.pluginId) {
            uninstallToolArtifact(cwd, currentCandidate.artifact.pluginId);
            uninstalled = currentCandidate.artifact.pluginId;
          }
          const parentCandidate = parent.candidateId ? policies.getCandidate(parent.candidateId) : null;
          if (parentCandidate?.artifact) {
            installToolArtifact(cwd, parentCandidate.artifact);
            reinstalled = parentCandidate.artifact.pluginId;
          }
        } catch (error) {
          ctx.log(`策略回滚时插件对账失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return { ...parent, uninstalled, reinstalled };
      },
      canary: () => policies.canary(),
      selectPolicy: (sessionId: string) => {
        const selected = policies.selectPolicy(sessionId);
        return { policyId: selected.policy.policyId, explored: selected.explored, spec: selected.policy.spec };
      },
      canaryPromote: (by?: string) => {
        const record = policies.canary();
        const result = policies.promoteCanary(by ?? 'user');
        // 灰度转正时才安装工具插件：批准→灰度→转正，生效在最后一步
        let installed: ReturnType<typeof installToolArtifact> | undefined;
        if (record?.candidateId) {
          const candidate = policies.getCandidate(record.candidateId);
          if (candidate?.artifact) installed = installToolArtifact(cwd, candidate.artifact);
        }
        return { ...result, installed };
      },
      canaryRollback: (by?: string) => policies.rollbackCanary(by ?? 'user'),
      generate: async (kind?: string) => {
        const deps = {
          episodes: store,
          lessons,
          policies,
          workspace: cwd,
          memoryRoot: root,
          model: options.model,
          llm: tryModel(true),
        };
        if (kind === 'tool-plugin') return generateToolCandidate(deps);
        return deps.model && deps.llm ? generatePromptCandidatesWithModel(deps) : generatePromptCandidates(deps);
      },
    };
    ctx.provide('memory.gate', gate);
    // 会话级策略选择：灰度按 ε 分流，并记录归属（供 observeEpisode 归因）
    ctx.provide('memory.policy.specFor', (sessionId: string) => {
      const selected = policies.selectPolicy(sessionId);
      return {
        policyId: selected.policy.policyId,
        explored: selected.explored,
        spec: selected.policy.spec,
      };
    });

    // 会话级 agent 配置：灰度补丁必须在建 runner 时应用，否则只有 prompt 段在线生效
    ctx.provide('memory.policy.applyAgentFor', (sessionId: string, mode: string, profile: Record<string, unknown>) => {
      const selected = policies.selectPolicy(sessionId);
      return applyAgentPatch(profile, selected.policy.spec.agentPatches?.[mode]);
    });

    /* ------------------------------ 只读 API ------------------------------ */

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/episodes',
      handler: (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        const url = new URL(req.url ?? '/', 'http://localhost');
        const limitRaw = Number(url.searchParams.get('limit') ?? 100);
        const learnableRaw = url.searchParams.get('learnable');
        const episodes = store.list({
          sessionId: url.searchParams.get('sessionId') ?? undefined,
          runId: url.searchParams.get('runId') ?? undefined,
          kind: (url.searchParams.get('kind') as EpisodeFilter['kind']) ?? undefined,
          learnable: learnableRaw === null ? undefined : learnableRaw === '1' || learnableRaw === 'true',
          limit: Number.isFinite(limitRaw) ? limitRaw : 100,
        });
        sendJson(res, 200, {
          episodes: episodes.map((episode) => ({ ...episode, archived: cards.isArchived(episode.episodeId) })),
          summary: store.summary(),
        });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/cards',
      handler: (_request, response) => {
        const { faces, backs } = cards.catalog();
        sendJson(response as ServerResponse, 200, {
          cards: cards.list(),
          faces,
          backs,
          archived: cards.archived(),
          total: cards.list().length,
        });
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/cards/draw',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const source = typeof body.source === 'string' ? body.source : 'manual';
          const force = source === 'easter';
          const card = cards.draw(source, force ? 1 : 0.35, force);
          sendJson(res, 200, { card, cards: cards.list() });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/memory/episodes/:id/archive',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const id = new URL(req.url ?? '/', 'http://localhost').pathname.split('/').filter(Boolean)[3] ?? '';
          if (!/^ep_[A-Za-z0-9_.-]+$/.test(id)) return sendJson(res, 400, { error: 'episodeId 不合法' });
          const archived = cards.archive(id);
          const card = archived ? cards.draw('archive', 0.45) : null;
          sendJson(res, 200, { archived, card, cards: cards.list() });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/summary',
      handler: (_request, response) => {
        sendJson(response as ServerResponse, 200, store.summary());
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/lessons',
      handler: (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        const url = new URL(req.url ?? '/', 'http://localhost');
        const query = url.searchParams.get('q') ?? '';
        const kind = url.searchParams.get('kind') as LessonKind | null;
        const limitRaw = Number(url.searchParams.get('limit') ?? 50);
        const matched = query
          ? lessons.search(query, { kind: kind ?? undefined, limit: 100 })
          : lessons.list({ kind: kind ?? undefined, limit: Number.isFinite(limitRaw) ? limitRaw : 50 });
        sendJson(res, 200, {
          lessons: matched.map((lesson) => lessonView(lesson, query)),
          total: lessons.list({ limit: 1000 }).length,
        });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/capsule',
      handler: (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        const url = new URL(req.url ?? '/', 'http://localhost');
        const query = url.searchParams.get('q') ?? '';
        const capsule = buildCapsule(lessons.list({ limit: 200 }), {
          query,
          budgetChars: options.capsuleChars ?? 6000,
          signalFor: (episodeId) => feedback.signalFor(episodeId),
        });
        sendJson(res, 200, {
          text: capsule.text,
          chars: capsule.chars,
          entries: capsule.entries.map((entry) => ({ lessonId: entry.lesson.lessonId, score: Math.round(entry.score * 1000) / 1000 })),
        });
      },
    });

    /* ----------------------------- bench → trials ----------------------------- */

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/trials/from-runs',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const rawPairs = Array.isArray(body.pairs) ? body.pairs : [];
          if (rawPairs.length === 0) {
            return sendJson(res, 400, { error: 'pairs 需要 [{ currentRunId, candidateRunId }]' });
          }
          const runsDir = join(cwd, '.harness', 'runs');
          const loadRun = (runId: string) => {
            const file = join(runsDir, `${runId}.json`);
            if (!/^[A-Za-z0-9_.-]+$/.test(runId) || !existsSync(file)) return null;
            try {
              return JSON.parse(readFileSync(file, 'utf8')) as import('../workflow/orchestrator/types.ts').Run;
            } catch {
              return null;
            }
          };
          const pairs = rawPairs.map((pair) => {
            const current = loadRun(String((pair as { currentRunId?: unknown })?.currentRunId ?? ''));
            const candidate = loadRun(String((pair as { candidateRunId?: unknown })?.candidateRunId ?? ''));
            if (!current || !candidate) throw new HarnessError('RUN_NOT_FOUND', '有一对 run 记录不存在或不可读');
            return { current, candidate };
          });
          const trials = trialsFromRunPairs(pairs);
          if (trials.length === 0) {
            return sendJson(res, 200, { trials, skipped: ['两种策略没有共同的节点，无法对照'] });
          }
          const candidateId = typeof body.candidateId === 'string' ? body.candidateId : '';
          if (candidateId) {
            const evaluation = gate.evaluate(candidateId, trials);
            return sendJson(res, 200, { trials, evaluation });
          }
          sendJson(res, 200, { trials });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    /* ----------------------------- 用户反馈 ----------------------------- */

    ctx.web.route({
      method: 'POST',
      path: '/api/memory/episodes/:id/feedback',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const url = new URL(req.url ?? '/', 'http://localhost');
          const parts = url.pathname.split('/').filter(Boolean);
          const episodeId = parts[3] ?? '';
          const body = await readJsonBody(req);
          const signal = body.signal === 'up' || body.signal === 'down' ? body.signal : null;
          if (!episodeId || !signal) {
            return sendJson(res, 400, { error: '需要 episodeId 与 signal=up|down' });
          }
          const record = feedback.set(episodeId, signal);
          sendJson(res, 200, { record, counts: feedback.counts() });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    /* ----------------------------- 归档学习设置 ----------------------------- */

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/search',
      handler: (request, response) => {
        const res = response as ServerResponse;
        const url = new URL((request as IncomingMessage).url ?? '/', 'http://localhost');
        const query = url.searchParams.get('q') ?? '';
        if (!query.trim()) {
          return sendJson(res, 400, { error: '需要 q 参数' });
        }
        sendJson(res, 200, {
          query,
          episodes: index.searchEpisodes(query, 50),
          lessons: index.searchLessons(query, 50),
        });
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/memory/settings',
      handler: (_request, response) => {
        sendJson(response as ServerResponse, 200, {
          modelLearning: modelLearningAllowed(),
          extractMode,
          model: options.model ?? null,
          llmAvailable: Boolean(llmFactory),
        });
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/memory/settings',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          if (typeof body.modelLearning !== 'boolean') {
            return sendJson(res, 400, { error: 'modelLearning 必须是布尔值' });
          }
          if (body.modelLearning && body.confirmToken !== true) {
            return sendJson(res, 409, {
              code: 'TOKEN_APPROVAL_REQUIRED',
              error: '开启归档学习会调用模型、消耗 token；确认后带 confirmToken: true 重试',
            });
          }
          writeLearningSettings(body.modelLearning);
          sendJson(res, 200, { modelLearning: body.modelLearning, extractMode });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    /* ------------------------------ 门控 API ------------------------------ */

    const apiError = (error: unknown): number => {
      const code = error instanceof HarnessError ? error.code : '';
      if (code === 'GATE_CANDIDATE_NOT_FOUND') return 404;
      if (
        code === 'GATE_NOT_PASSED' ||
        code === 'GATE_NOT_EVALUATED' ||
        code === 'GATE_ALREADY_PROMOTED' ||
        code === 'GATE_REJECTED' ||
        code === 'GATE_NOTHING_TO_ROLLBACK' ||
        code === 'CANARY_ACTIVE' ||
        code === 'CANARY_NONE' ||
        code === 'CANARY_MISSING_POLICY'
      ) {
        return 409;
      }
      return 400;
    };
    const reply = (res: ServerResponse, fn: () => unknown): void => {
      try {
        sendJson(res, 200, fn());
      } catch (error) {
        sendJson(res, apiError(error), {
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof HarnessError ? error.code : undefined,
        });
      }
    };
    const candidateIdOf = (url: URL): string => url.pathname.split('/').filter(Boolean)[3] ?? '';

    ctx.web.route({
      method: 'GET',
      path: '/api/gate',
      handler: (_request, response) => {
        const res = response as ServerResponse;
        reply(res, () => ({
          current: gate.current(),
          canary: gate.canary(),
          candidates: gate.candidates(),
          achievements: gate.achievements(),
          thresholds: gate.thresholds,
        }));
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/candidates',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(request as IncomingMessage);
          reply(res, () =>
            gate.create({
              kind: typeof body.kind === 'string' ? body.kind : 'prompt',
              title: String(body.title ?? ''),
              why: String(body.why ?? ''),
              specPatch: body.specPatch,
              evidenceEpisodes: Array.isArray(body.evidenceEpisodes) ? (body.evidenceEpisodes as string[]) : undefined,
            }));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/candidates/:id/evaluate',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const id = candidateIdOf(new URL(req.url ?? '/', 'http://localhost'));
          reply(res, () => gate.evaluate(id, (body.trials ?? []) as GateTrial[]));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/candidates/:id/approve',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const id = candidateIdOf(new URL(req.url ?? '/', 'http://localhost'));
          reply(res, () => {
            const value = gate.approve(
              id,
              typeof body.approvedBy === 'string' ? body.approvedBy : 'user',
              { canary: body.canary === true, ratio: typeof body.ratio === 'number' ? body.ratio : undefined },
            );
            const card = cards.draw('learn', 0.35);
            return { ...value, card, cards: cards.list() };
          });
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/candidates/:id/reject',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const id = candidateIdOf(new URL(req.url ?? '/', 'http://localhost'));
          reply(res, () => gate.reject(id, String(body.reason ?? ''), typeof body.by === 'string' ? body.by : 'user'));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/rollback',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          reply(res, () => gate.rollback(typeof body.by === 'string' ? body.by : 'user'));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/gate/generate',
      handler: async (request, response) => {
        const req = request as IncomingMessage;
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(req);
          const kind = typeof body.kind === 'string' ? body.kind : 'prompt';
          // 生成候选会让模型看失败簇/写补丁，消耗 token：必须由用户显式确认
          if (body.confirmToken !== true) {
            return sendJson(res, 409, {
              code: 'TOKEN_APPROVAL_REQUIRED',
              error: '生成候选会调用模型、消耗 token；确认后带 confirmToken: true 重试',
            });
          }
          const result = await gate.generate(kind);
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'GET',
      path: '/api/policy',
      handler: (_request, response) => {
        const res = response as ServerResponse;
        reply(res, () => ({ current: gate.current(), canary: gate.canary() }));
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/policy/promote-canary',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(request as IncomingMessage);
          reply(res, () => gate.canaryPromote(typeof body.by === 'string' ? body.by : 'user'));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.web.route({
      method: 'POST',
      path: '/api/policy/rollback-canary',
      handler: async (request, response) => {
        const res = response as ServerResponse;
        try {
          const body = await readJsonBody(request as IncomingMessage);
          reply(res, () => gate.canaryRollback(typeof body.by === 'string' ? body.by : 'user'));
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      },
    });

    ctx.log(`记忆库就绪：${store.root}（抽取：${extractMode}${llmFactory ? '' : ' · 无模型后端，退回规则'}）`);
  },
} satisfies HarnessPlugin;
