# 记忆与自我迭代：事件记忆库 + RL 门控

> 状态：**P0–P4 已实现**（331 测试全绿），memory 为原生插件。取代此前的 `profiles.json` 时代记忆概念。

## 0. 一句话

给 agent 一套**不靠文件系统自由读写的记忆**：把每次任务压成可度量的 Episode，用客观信号算奖励，
再用三道显式门控把「候选改进」晋升成策略——记忆、harness 配置、甚至新工具插件代码，都走同一条门控流水线。

## 1. 对齐 Hermes，但换掉存储层

Hermes Agent（Nous Research）的记忆体系是这样运转的（[Memory Providers](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory-providers)、[Features Overview](https://hermes-agent.nousresearch.com/docs/user-guide/features/overview)）：

1. 把 memory provider 的上下文注入系统提示词；
2. 每轮前**预取**相关记忆（后台、不阻塞）；
3. 每轮后把对话同步给 provider；
4. 会话结束时**抽取记忆**；
5. 把内建记忆写入镜像过去；
6. 另外给 agent 加 provider 专属工具（search/store/manage）。

内建部分是有界、策展式的 `MEMORY.md` / `USER.md`；外部 provider 一次只能启用一个（Honcho / OpenViking / Mem0 / RetainDB / ByteRover …）。
其中 OpenViking 的做法值得抄：**分级加载 L0(~100 tok) → L1(~2k) → L2(全文)**，会话提交时自动抽取成 6 类（profile / preferences / entities / events / cases / patterns）；
MemoryRouter 这类 provider 的预取有 2.5s 超时与 24k 字符上限。

**我们保留这套“注入/预取/同步/抽取/工具”的循环，但把记忆换成事件库**：

- 不提供 `memory/*.md` 让 agent 自己写；
- 不把原始对话当记忆；
- 记忆是 `Episode → Lesson → Policy` 三段式，**只追加**，由门控决定什么能进入下一轮行为。

理由：文件式记忆不可度量、不可回滚、容易变成“agent 的日记本”；而自我迭代需要的是可比较的证据。

## 2. 总体结构

```text
                 ┌────────────────────────────────────────────────┐
  每次任务 ──────▶  Episode 归档（append-only + 哈希链 + fsync）    │
                 └───────────────┬────────────────────────────────┘
                                 │
                    ┌────────────▼────────────┐
                    │  Reward（客观为主）      │ 验收 / 测试 / 成本 / 违规
                    └────────────┬────────────┘
                                 │
        ┌────────────────────────▼─────────────────────────┐
        │ Gate A 入库闸 → Gate B 候选闸 → Gate C 晋升闸      │
        │         （统计检验 + 人工点一下 + 回滚）            │
        └────────────────────────┬─────────────────────────┘
                                 │ 晋升（原子写 + fsync）
                    ┌────────────▼────────────┐
                    │ Policy 库（不可变 + 指针）│ → harness 配置 / 工具插件 / prompt 段
                    └────────────┬────────────┘
                                 │ 检索
                    ┌────────────▼────────────┐
                    │ Capsule 注入（有界、稳定）│ → 下一轮任务
                    └─────────────────────────┘
```

## 3. 数据层

目录只是内部格式，**对外只有工具和 UI**；agent 没有“写入某个文件”的权限。

```text
.harness/memory/
  episodes/<YYYY-MM-DD>.jsonl   # Episode，append-only，带 prevHash
  lessons/<lessonId>.json       # 从 Episode 抽取的经验（结构化、可衰减）
  policies/<policyId>/          # 不可变策略快照
    policy.json                 # meta：父版本、来源候选、diff 摘要
    agents.patch.json           # 对 .harness/agents.json 的覆盖
    plugins/<toolId>/...        # 生成的工具插件（可选）
  policies/current              # 指针文件（写临时文件 + rename）
  gate/<candidateId>/           # 候选：diff / 评测报告 / 批准记录 / 生成的工具代码
  gate/gate.jsonl               # 审计流：created / evaluated / approved / rejected / rolled-back
  achievements/<id>.json        # 成就卡事件（给用户侧系统读）
  manifest.json                 # 段文件清单、长度、哈希链头
```

### 3.1 Episode

一条 Episode ≈ 1–2 KB，不是对话原文：

```json
{
  "episodeId": "ep_01J...",
  "sessionId": "s_...",
  "runId": "run_...",
  "nodeId": "n1",
  "mode": "long-horizon",
  "task": { "brief": "给缓存加失效时间", "acceptance": [{ "kind": "cmd", "cmd": "npm test" }] },
  "actions": { "tools": ["read", "edit", "shell"], "steps": 12, "retries": 1,
               "filesChanged": ["src/cache.ts"], "approvals": { "asked": 3, "rejected": 0 } },
  "outcome": { "status": "passed", "acceptance": { "total": 2, "passed": 2 },
               "tests": { "ran": true, "passed": true },
               "tokens": { "in": 12000, "out": 900 }, "durationMs": 83000,
               "userSignal": null },
  "reward": { "scalar": 2.71, "delta": 1.12, "components": { "acceptance": 3.0, "test": 1.0, "cost": -1.29, "violations": 0 }, "version": "r1" },
  "harnessRef": "policy:sha256:ab12…",
  "env": { "platform": "win32", "model": "deepseek-flash", "sandbox": "workspace-write" },
  "ts": "2026-11-25T15:04:05.000Z",
  "prevHash": "sha256:…"
}
```

阈值约定：

- **没有验收也没有测试**的会话仍然入库，但标记 `evidence: "weak"`，**不参与晋升**（Gate A）。
- 被中断 / 报错的 Episode 只进失败挖掘，永不当正例。
- 每写一条就 `fsync(fd)`；session/run 结束时再 fsync 一次。启动时校验哈希链，尾部半行截断。

### 3.2 Lesson

Lesson 是“可注入的策略化经验”，不是原文摘要：

```json
{
  "lessonId": "ls_...",
  "kind": "pattern",            // constraint | recipe | failure | tool-usage | env-fact | acceptance
  "text": "本仓库改完必须跑 `pnpm test`；它在 pwsh 下要加 `--runInBand` 才不超时。",
  "appliesTo": ["**/*.ts"],
  "confidence": 0.82,
  "support": 7,                 // 支持它的 Episode 数
  "contradict": 1,
  "ttlDays": 120,
  "sourceEpisodes": ["ep_...", "ep_..."],
  "score": 0.71                 // 置信度 × 时效 × 支持度，检索用
}
```

## 4. 奖励（客观为主，用户为辅）

```text
hard_floor = (验收全部通过) 且 (无审批违规) 且 (测试通过)
cost       = 0.5·norm(steps/stepsBase) + 0.3·norm(tokens/tokensBase) + 0.2·norm(duration)

r  = 3.0·acceptancePassRate + 1.0·testPass − cost − 2.0·violations
Δr = r − r_baseline
```

- **Δr 而不是 r**：项目已有 `--baseline` 与 [`src/bench/run.ts`](../src/bench/run.ts)，直接复用做“同一任务的对照”。
- 用户 👍/👎 只在 `evidence: weak` 的 Episode 上给 0.2 权重做 tie-breaker，不主导学习（避免讨好用户）。
- hard_floor 不通过 → `scalar` 照算，但 `learnable: false`。

## 5. 三道门控

### Gate A｜入库闸

- outcome 完整、reward 分量齐全、`evidence: strong` 才进入学习集；
- 任何 `userSignal` 都不覆盖客观结论。

### Gate B｜候选闸

候选来自失败簇 / 低分簇 / 新环境事实。候选只能改这些面（**内容不设白名单，但改动面必须结构化**）：

| 面 | 形态 |
|---|---|
| prompt 段 | 新增/替换 `PromptSection`（如 recipe / constraint） |
| 工具菜单 | `agents.json` 的 `tools.include` 增删 |
| 工具描述 | 现有工具 `description` 措辞 |
| 压缩参数 | `compaction.*` |
| 计划器提示 | `mode-long-horizon` 的编排提示 |
| 新工具插件 | `.harness/memory/gate/<cid>/tool/` 下的完整插件源码 |

每个候选必须带：`why`（假设）、结构化 diff、影响面、回滚点。

### Gate C｜晋升闸

离线重放，held-out 按**时间切分**（不随机）：

```text
样本 n ≥ 20（bench 任务 + 归档 Episode 混合）
胜率 ≥ 0.60
Δr 的 bootstrap 95% 下界 > 0
hard_floor 无回归
成本回归 ≤ 15%
→ 人工一键批准（永远保留）
```

通过后：

1. 写 `policies/<newId>/`（含 patch 与插件代码），fsync；
2. 原子更新 `policies/current` 指针；
3. `gate/gate.jsonl` 记 `approved`；
4. 产生 `achievements/<id>.json`（成就卡事件，见 §8）；
5. **灰度**：先 20% 任务用新策略，Δr < −0.1 自动回滚指针。

## 6. 记忆怎么被用（区别于文件系统）

- **Capsule 注入**：任务开始时按 brief 检索 top-k Lesson，拼成 ≤1.5k token 的 `memory-recall` 段，
  放进系统提示词**稳定前缀**（每轮不变，避免破坏前缀缓存）。
- **分级读取**：`memory_read(lessonId, tier=abstract|overview|full)`，默认只给抽象，模型要细节再展开（抄 OpenViking 的 L0/L1/L2）。
- **工具面**：
  - `memory_search(query, filters)` — 检索 Episode/Lesson（返回 id + 摘要 + 分数，不含原文）；
  - `memory_read(id, tier)` — 分级读；
  - `memory_forget(id)` — 遗忘（记为 tombstone，append-only 不物理删）；
  - `memory_stats()` — 学了多少、误报多少。
- **衰减**：`score = confidence · recency(ttl) · supportRatio`；低分自动降权，TTL 到期归档。
- **反向校验**：新 Episode 若与某 Lesson 矛盾，降低其 confidence（contradict+1），低于阈值自动停用。

## 7. 工具自迭代（允许生成新工具插件代码）

用户决定：**生成不设限制**，harness 可以为了“更懂她”而写任何工具。因此风险控制放在**晋升闸**而不是生成闸。

```text
失败簇 ──▶ 候选工具（完整插件源码 + schema + 自带验收用例）
        ──▶ 隔离加载（临时工作区里 dry-load，不接真实会话）
        ──▶ 契约测试（候选自带的用例 + 内置冒烟）
        ──▶ A/B：有工具 vs 无工具，bench 任务上比 Δr
        ──▶ 人工批准
        ──▶ 落 .harness/plugins/<id>/ + plugins.json（fsync + 原子 rename）
        ──▶ 成就卡：记录“学到了什么工具、为什么、胜在哪里”
```

- 生成物先只存在于 `gate/<cid>/` 下，**不参与运行**；只有批准后才复制进 `.harness/plugins/` 并重载。
- 代码里可以有任何实现（无内容限制），但要在沙箱工作区里跑契约测试；失败即候选作废，记 `gate.jsonl`。
- 所有生成物与评测报告一起归档，永远可回滚到上一 policy。

## 8. 成就卡（用户侧系统的钩子）

`gate/promoted` 除写入审计外，还落一条可渲染事件：

```json
{
  "achievementId": "ach_...",
  "title": "学会了先跑测试再改缓存",
  "lesson": "改 src/cache.ts 前先跑 pnpm test，能提前发现失效时间断言。",
  "evidence": { "episodes": ["ep_…", "ep_…"], "winrate": 0.72, "deltaR": 0.94, "n": 26 },
  "policy": { "from": "sha256:ab12", "to": "sha256:cd34" },
  "approvedBy": "user",
  "ts": "…"
}
```

成就卡怎么画、怎么集卡、给什么奖励，留给你后面的设计；这里只保证**事件、证据、diff 都能追溯**。

## 9. 接线点（现状核对）

| 需求 | 现状 | 动作 |
|---|---|---|
| 插件事件总线 | `PluginContext.events.on` 已存在，但 `emitPluginEvent` **没有任何调用点** | P0 先在内核 `turn/end` 与编排器 `run-end` 各加一个发射点 |
| prompt 注入 | `ctx.prompt.section` 可用 | memory 插件注册稳定段 |
| Web API | `ctx.web.route` 可用 | `/api/memory/*`、`/api/gate/*` |
| 页面 | 单页壳 `/api/memory` 之外再加 `/memory` 路由与侧栏入口 | 复用 Agent 页的 panel 结构 |
| 数据存储 | 无依赖，Node 24 | JSONL + 倒排（必要时 `node:sqlite`） |
| 评测 | `--baseline` / `--bench` 已存在 | 直接当 Gate C 评测器 |
| 外部 agent | `agent-router` 走 CLI，无 Episode | 由同一个 `turn/end` 发射点覆盖 |
| 隐私 | 本地存储，无遥测 | 密钥打码后入库（抄 Hermes 的 scrub 思路），其余原文不出本机 |

## 10. 分阶段

| 阶段 | 范围 | 验收 |
|---|---|---|
| **P0** ✅ | 事件发射点 + Episode 写入（fsync + 哈希链 + 崩溃恢复）+ reward 计算 + `/api/memory/episodes` + `/memory` 只读页 | 跑一个长程任务，能在页面看到 Episode 与 Δr |
| **P1** ✅ | Lesson 抽取（规则 + 可选模型）+ Capsule 注入 + `memory_search` / `memory_read` / `memory_forget` | 第二次同类任务出现“上次的教训” |
| **P2** ✅ | Gate A/B/C + bench 评测 + 批准/回滚 UI + 成就事件 | 手写一条 prompt 补丁，走完门控并晋升 |
| **P3** ✅ | 候选自动生成（失败簇 → prompt/工具描述）+ 工具插件生成流水线 | 自动提出一条有效补丁 |
| **P4** ✅ | 在线 bandit（ε-greedy）+ 灰度 + 自动回滚 | 线上稳定选优 |

## 17. P4 实现状态（2026-11-25）

| 项 | 落地 |
|---|---|
| 灰度批准 | `approveCanary`：写策略快照但**不动 current 指针**，按 `ratio`（默认 20%）分流新会话 |
| 分流 | `src/plugins/memory/policies.ts` 的 `shouldExplore`：sessionId 确定性 hash（avalanche 混合）→ 同一会话永远同一侧，比例近似 ε |
| 归属 | `specFor(sessionId)` 在会话创建时选策略并写 `assignments.jsonl`；Episode 落盘后 `observeEpisode` 按 sessionId 归因 |
| 裁决 | `evaluateCanary`：n<10 warmup；Δr 下界 < −0.1 或硬伤率 +25% → rollback；n≥20 且下界>0 → promote；否则 keep |
| 自动 | 每条 Episode 观察一次；rollback 清灰度、指针不动；promote 移动指针 + 写成就（`achievements/*.json`） |
| 手动 | `GET /api/policy`、`POST /api/policy/promote-canary`、`POST /api/policy/rollback-canary`；UI 灰度区（转正/回滚）与候选「灰度 20%」按钮 |
| 应用面 | 灰度按会话应用 **prompt 段 + agent 配置补丁**（模型/工具菜单/沙箱/压缩/步数），建 runner 时生效，不需要重启；长程模式的系统 agent 同样按会话取补丁 |
| 测试 | 探索比例与稳定性、裁决四态、自动回滚/转正、`specFor` 分流、路由；HTTP 冒烟验证 current 不动 → 转正后移动 + 成就 |

P4 的口径：

- 观测只统计带 session 归属的 Episode（会话轮次）；编排节点的 Episode 没有 sessionId 时不参与灰度归因。
- 自动转正/回滚都会写 `gate/gate.jsonl`；灰度历史归档到 `policies/canary-history.jsonl`。
- 灰度期间工具插件不会安装；只有转正那一步才安装（批准 → 灰度 → 转正 → 生效）。


## 16. P3 实现状态（2026-11-25）

| 项 | 落地 |
|---|---|
| 失败簇 | `src/plugins/memory/generate.ts` 的 `failureClusters`：同签名失败 Episode 聚合（验收失败 / status failed / error） |
| prompt 候选 | 规则：高支持 failure Lesson → prompt 段（去重后建候选）；模型：失败簇 JSON → 最多 3 条 `{title, why, text}`，解析失败安静退回规则 |
| 工具候选 | 模型产出 `{pluginId, files, cases}` → `validateToolArtifact`（路径/体积/结构）→ 落盘 `gate/_staging/<id>/` → **契约测试** → 通过才 `createCandidate(kind=tool-plugin)` |
| 契约测试 | `src/plugins/memory/artifacts.ts`：独立 node 子进程加载插件、注册工具、跑 cases（每例 5s、总 20s 超时），stdout/stderr 落文件（不依赖管道），结果写入候选 |
| 安装 | 批准后写 `.harness/plugins/<pluginId>/`（逐文件 fsync）+ 原子更新 `.harness/plugins.json`；`installedPlugin` 记入成就 |
| API / UI | `POST /api/gate/generate`（prompt / tool-plugin）；`/memory` 页「从失败簇生成候选」「生成工具插件」按钮、产物与契约徽标、「批准并安装」 |
| 测试 | 结构校验、子进程契约、安装幂等、失败簇生成与去重、服务/路由断言 |

P3 的口径：

- 工具生成必须有模型后端；无 key 时明确返回 `skipped`，不造垃圾候选。
- 契约测试会**真的执行生成代码**（用户明确不设内容限制）；用独立进程 + 文件输出隔离，失败即淘汰，不进入候选。
- 安装后需要重启才加载（插件在启动时装配）；候选、契约输出、成就都留在磁盘，可审计、可回滚。
- 自动生成只到「候选」为止：评测（trials）与人工批准仍不可跳过。


## 15. P2 实现状态（2026-11-25）

| 项 | 落地 |
|---|---|
| 策略快照 | `src/plugins/memory/policy-store.ts`：`policies/<id>/policy.json` 不可变；`policies/current` 指针用「临时文件 + fsync + rename」原子替换；回滚 = 指针回父版本 |
| 候选 | `gate/<candidateId>.json`：结构化 `specPatch` + `why` + 证据 Episode；创建时做结构性校验（不是内容审查） |
| 评测（Gate C） | `src/plugins/memory/policies.ts`：`evaluateTrials` 五道闸——样本量、胜率、确定性 bootstrap 5% 下界、硬伤回归、成本回归；评测输入是 `trials`（bench/CI 产出的每样本对照） |
| Gate A | 沿用 Episode 的 `learnable`/`evidence`：弱证据不进学习集；评测样本来自可学习 Episode 的 held-out 对照 |
| Gate B | 候选必须带 `why` 与结构化 diff；P2 允许改 `promptSections` 与 `agentPatches`（每模式浅合并一层） |
| 人工批准 | `approve` 要求「已评测且通过」；未评测/未通过/已拒绝都会被 409 拒绝 |
| 应用 | composition root 读 `memory.policy.sections`（新会话系统提示词）与 `memory.policy.applyAgent`（各模式 agent 配置）；工具菜单补丁留给 P3 |
| 成就 | 晋升时写 `achievements/<id>.json`：标题、lesson（why）、n/Δ/胜率/下界/硬伤/成本、policy from→to、approvedBy |
| API / UI | `GET /api/gate`、`POST /api/gate/candidates`、`POST /api/gate/candidates/:id/{evaluate,approve,reject}`、`POST /api/gate/rollback`；`/memory` 页有候选、评测、批准、拒绝、回滚与成就列表 |
| 测试 | `test/memory.test.ts` 新增门控数学、补丁合并、策略生命周期、插件服务与路由；`test/web.test.ts` 覆盖 `:id` 插件路由匹配 |

P2 的口径：

- 评测不自动跑模型：`trials` 由 bench/CI 提供，门控只做统计判定与审计——这样离线可测、结论可复现。
- 策略面只允许「提示词段 + 每模式 agent 配置」；审批策略、sandbox 放宽这类字段不在 P2 白名单里，扩面要改代码（有测试兜底）。
- 回滚不删除成就与候选记录：证据链保留，随时能解释「为什么当时同意」。


## 11. 风险

- **奖励黑客**：只优化步数/成本。对策：hard_floor + 成本项仅在通过后计分 + 抽查 diff 是否真的生效。
- **自修改膨胀**：越改越复杂。对策：晋升需正 Δr、成本回归上限、被拒候选留档避免重复试错。
- **过拟合**：时间切分 held-out、最小样本量、bootstrap 下界。
- **可审计性**：append-only + 哈希链 + 每条晋升带证据链；人类随时可回滚。
- **性能**：Episode 写入是异步批量 + fsync，不阻塞对话主循环；检索走内存索引。

## 12. 待你确认的细节

已按“文档默认”定稿：奖励权重 3 / 1 / 1 / 2；Lesson 抽取用主模型；`/memory` 第一版只读；灰度 20% 留到 P4。

## 13. P0 实现状态（2026-11-25）

| 项 | 落地 |
|---|---|
| 插件入口 | `src/plugins/memory/index.ts`（用户插件，可独立禁用） |
| 存储 | `src/plugins/memory/store.ts`：JSONL 分段、逐条 fsync、哈希链、半条截断、中间损坏拒绝写入 |
| 奖励 | `src/plugins/memory/reward.ts`：`r1` 公式、hard floor、Δr 参考值 |
| 事件压缩 | `src/plugins/memory/episode.ts`：`turn/end` 与 `run-end` 两条来源 |
| 事件接线 | 内核插件总线在 `turn/end`、`run-end`、审批决定处发射（`emitPluginEvent` 此前没有调用点，P0 一并接上） |
| HTTP | `GET /api/memory/episodes`、`GET /api/memory/summary`（插件路由，WebServer 在 404 之前分发） |
| UI | `/memory` 只读页：汇总芯片 + Episode 卡片；侧栏入口 |
| 测试 | `test/memory.test.ts`（11 条）、`test/web.test.ts` 插件路由分发 |

P0 的口径：

- 会话轮次通常**弱证据**（没有验收）→ `scalar: null`、不参与晋升；跑过测试命令才算强证据。
- 编排节点的验收 → 强证据；`baseline` 运行按 brief 生成参考 Episode，节点 Episode 的 Δr 优先找同签名历史，其次找基线。
- 配置注入：composition root 把 `cwd/model/sandbox` 注入插件配置（插件配置不是静态值）。
- 已知限制：步骤数按 assistant 消息计；审批计数依赖 `approval:decision`；LLM 用量在 mock 下为 0。

## 14. P1 实现状态（2026-11-25）

| 项 | 落地 |
|---|---|
| Lesson 存储 | `src/plugins/memory/lesson-store.ts`：append-only JSONL + 哈希链 + fsync；同 `(kind, signature, text)` 自动并成修订（support+1、置信上调）；遗忘是墓碑 |
| 抽取 | `src/plugins/memory/lessons.ts`：规则抽取（测试命令/验收失败/改动目录/审批拒绝）默认生效；`extract=llm/auto` 时用主模型提炼（可注入 fake adapter 测试），失败/无 key 安静退回规则且不阻塞 |
| 打分 | 置信度 × 时效（TTL 半衰） × 支持度 × 查询相关度 + 签名匹配 |
| Capsule | `src/plugins/memory/capsule.ts`：相关度过滤（命中词/通用经验/同签名）+ 字符预算（默认 6000），按 kind 分组注入 |
| 注入点 | 内核 `LoopDeps.contextProvider`：**只在会话第一次 turn**、`user/message` 之前追加 `system/message`，不破坏后续前缀缓存 |
| 工具 | `memory_search` / `memory_read`（abstract/overview/full 分级）/ `memory_forget`（墓碑）；由 composition root 并入会话工具表与系统提示词工具名 |
| API | `GET /api/memory/lessons`、`GET /api/memory/capsule?q=` |
| UI | `/memory` 增加“经验”列表与 Capsule 预览 |

P1 的口径：

- 抽取在 `turn/end` / `run-end` 后同步做规则、异步做模型；Episode 已落盘，模型慢或挂掉不影响会话。
- `memory_*` 工具只在 memory 原生插件启用时出现（原生插件不可禁用，故始终可用）。
- 端到端已验证：先种一条经验，再用 CLI 跑同类任务，session JSONL 的第 3 条事件（首个 user 之前）就是 Capsule。

## 18. 原生插件与 token 审批（2026-11-26）

memory 现在是根 `plugins.json` 里的**原生插件**（`required: true`）：随 harness 启动加载，不能从插件页禁用，也不依赖用户安装。

归档学习的成本边界：

| 操作 | 是否花 token | 批准方式 |
|---|---|---|
| Episode 落盘、规则抽取、Capsule 注入 | 否 | 无需批准 |
| 后台模型提炼 Lesson | 是 | 记忆页开关 / `--memory-model-learning` / 配置 `modelLearning: true` |
| `POST /api/gate/generate`（prompt / 工具插件候选） | 是 | 请求体 `confirmToken: true`，否则 409 `TOKEN_APPROVAL_REQUIRED` |

批准状态落在 `<workspace>/.harness/memory/settings.json`（`{"modelLearning":true|false}`），优先级高于插件配置；`GET/POST /api/memory/settings` 读写，关闭不需要确认。

默认 `extract: "auto"` 只代表“有后端时可用模型”，实际调用前仍要 `modelLearning` 批准——默认 false，所以开箱不花 token。

## 19. 保留与归档（2026-11-26）

- 会话 JSONL：活动文件超过 `HARNESS_SESSION_SEGMENT_BYTES`（默认 8 MiB）时切到 `.seg-<epoch>.jsonl`，读取时按分段顺序拼接，`seq` 仍连续；`list()` 只列活动文件。
- Episode：默认保留 90 天（`HARNESS_MEMORY_RETENTION_DAYS`），更早的日期分段移到 `.harness/memory/archive/episodes/`，`archive/episodes/index.json` 记录链锚点（最后一条的 hash）。
- 列表/摘要只统计活动分段；追加时从归档锚点继续，重新加载仍能验证哈希链（测试覆盖“归档 + 新增 + 再打开”）。

## 20. SQLite 派生索引（2026-11-26）

- `.harness/index.sqlite`：`sessions` / `episodes` / `lessons` 三张表 + FTS5；JSONL 仍是唯一真相，索引可随时重建。
- 写入路径同步更新：SessionStore 创建/追加/删除、MemoryStore 追加 Episode、LessonStore 写修订都会 upsert。
- 空库启动时从现有 JSONL 重建；中文短词 FTS 命中不了时自动退回 `LIKE`。
- 查询面：`GET /api/sessions?q=`、`GET /api/memory/search?q=`。

## 21. 记忆闭环（2026-11-26）

| 能力 | 落地 |
|---|---|
| bench → trials | `POST /api/gate/trials/from-runs`：用 `{pairs:[{currentRunId,candidateRunId}]}` 按节点对齐两种 run，折算 reward/hardFloor/cost；带 `candidateId` 时直接评测 |
| 用户信号 | `POST /api/memory/episodes/:id/feedback`（up/down）追加到 `feedback.jsonl`；Capsule 打分对 down 来源降权、up 来源轻微加权 |
| 插件版本 | `ToolArtifact.version` 写入清单；升级前把旧目录移到 `.harness/plugins/.backup/<id>-*` |
| 回滚对账 | 策略回滚时卸载当前策略的 tool-plugin、装回父策略的 artifact；成就保留作审计 |






