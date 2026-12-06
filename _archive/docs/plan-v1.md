# 自建 Agent Harness 方案（对照 DeepSeek Harness 抄骨架）

> **一句话结论**：DSH 的架构值得抄，但只值得抄「六个骨架」。它那 48 万行里约 80% 是平台化成本（Cordis 插件树、profile/bundle/patch 组合、Web GUI、RPC 网关、插件市场、遥测），跟「本地 CLI agent 能跑起来」无关。按下面骨架重写，核心代码 8k–15k 行 TS，**2–4 周可到"自己每天用"的程度**，不必先造平台。

---

## 0. 先看清成本，再决定抄到哪一层

以下是本机安装的 DSH **0.2.2-rc.3** 实测数据（`@deepseek-ai/*` 下，排除 `lib/`、`docs/`、嵌套 `node_modules`）：

| 指标 | 数值 |
|---|---|
| 包数量 | 338 个 `@deepseek-ai/*` 包 |
| TS 源文件 | 2,613 个 |
| TS 源码行数 | **484,300 行**（21.2 MiB） |
| Node 要求 | `>= 24.9.0` |
| 运行形态 | Desktop(Electron) / web / headless / sdk / sdk-minimal / acp 五套 profile |
| 底座 | Cordis 4.1（插件即一切，含 agent loop 本身） |
| 许可证 | MIT |

这组数字决定了策略：**整包抄 = 你在接手一个平台；抄骨架 = 你在写一个程序**。MIT 许可意味着参考它的实现没有法律障碍，但把 48 万行搬进自己的仓库、还要能改，成本远超重写。

---

## 1. 值得抄的六个骨架（这才是 DSH 的精华）

### 1.1 事件日志是唯一真相，消息是投影

DSH 不维护"消息数组"，而是维护一条**只追加的会话事件流**，模型历史每次由 `deriveMessages()` 从日志里**纯函数投影**出来。

- 事件信封：`{ type, seq, time, data }`，另有 `surfaceOp: 'append' | { op:'replace', startSeq, endSeq }`。
- 要点：`turn/start|end`、`step/start|end`、`user/message`、`system/message`、`assistant/message`、`tool/call`、`tool/result`、`request/header`、`assistant/attempt`。
- 核心规矩：**模型可见即已记录**。任何能进模型上下文的东西，必须先落成事件；因此任何一次请求都能从日志完整重建（可回放、可审计、可 fork）。
- `surfaceOp.replace` 是神来之笔：**压缩不删除历史**，只是把 `[startSeq, endSeq]` 这段从"模型可见面"里替换掉，日志仍然完整，回放结果确定。

**你怎么简化**：事件类型砍到 8 类（见 §1.1 表下注），单文件 JSONL，`turn/end` 时 fsync。不要 generation/migration 机制（那是"已发布格式不破坏兼容"的代价，你没有外部读者，不需要）。

### 1.2 轮次 / 步骤状态机

DSH 把「一次模型请求 + 它调用的工具」叫一个 **step**，「零个或多个 step」叫一个 **turn**：

```
turn/start
  领取 next-step 输入 + 一条 next-turn 消息
  组装 system sections + runtime context + 已准入的 tools schema
  step/start
  agent/request → 冻结请求 → stream
    assistant-stream chunk*   （text-delta / reasoning-delta / tool-call-delta）
    assistant/message | assistant/attempt
  tool/call* → pre-execute → execute → post-execute → tool/result*
  step/end
  还欠一次请求（有 tool_calls）或来了 next-step 输入 → 回到领取，下一步
turn/end
```

关键语义（这些是踩坑后才会想到的）：
- **输入走同一个 inbox**，分 `nextStep`（插进当前 turn）与 `nextTurn`（下一 turn）；这天然支持"边跑边追加指令"。
- **轮次关闭有 reason**：`complete / aborted / error`；取消后必须给未分发的工具调用补一条合成 `tool/result`（`ABORTED_BEFORE_DISPATCH`），否则历史里 tool_calls 与 tool_results 不配对，下一次请求直接被 API 拒绝。
- 失败的 step 关闭前要补 `TOOL_NOT_STARTED` / `TOOL_OUTCOME_UNKNOWN`，且**不自动重试结果不明者**（可能已经产生了副作用）。

### 1.3 工具注册表 + 三段流水线

DSH 的工具不是"一个函数"，而是一份声明 + 一条带把关的流水线：

```
validateArgs → tools/pre-execute(waterfall, 可 allow/deny/ask)
            → guard(只能 deny，不可翻案)
            → tools/execute(around：超时/重试/计量)
            → body(args, exec)
            → projectContent → tools/post-execute(accept | block)
            → finalizeContent → tools/result(冻结)
```

几个必须抄的点：
- **`value` 与 `content` 分离**：工具体返回规范 JSON `value`，`render()` 生成给模型看的 `ContentBlock[]`，`presentCall/presentResult` 生成给 UI 看的卡片。三者互不污染——这是"同一份结果既要给模型又要给人看"问题的正解。
- **并发按 `isConcurrencySafe(args)` 分类**：安全的一起跑（默认池上限 10），不安全的独占并形成屏障；结果**按模型调用顺序**提交。
- **审批不是钩子，是 pre-execute 的一种返回值**：`{ kind:'ask' }` 由审批 seam 解析，只有 `allowed-once` 放行；且**人的决定不缓存**（每次新 id），缓存的是沙箱侧授权。
- **大输出不截断就落盘**：bash 保尾部 + 全文写文件报路径；grep/glob 超限把完整列表写进 spill 存储再返回定位符。

### 1.4 能力 seam：一个接口，多个后端

"seam" = Service Definition + Provider + Consumer 三角。DSH 里换一个 provider 就换掉整个产品形态（`ctx.fs` 指向远程 = Bash/PTY/LSP 一起搬过去）。你只需要三条 seam：

| seam | 接口 | 本地实现 | 以后的扩展 |
|---|---|---|---|
| `LlmAdapter` | `stream(req, signal) → AsyncIterable<StreamChunk>` | OpenAI 兼容 / Anthropic | 本地 vLLM、Ollama、网关 |
| `FsProvider` | `resolve/stat/readText/writeText/editText/listDir/glob/grep` | Node fs | 远程/容器 |
| `Sandbox` | `confine(argv, policy) → { argv, enforcement }` | 见 §1.6 | WSL2 / Docker / bwrap |

沙箱这条 seam 的产物**必须是另一份 argv**（不是进程内的包装），因为隔离只能在 spawn 之前施加，跑起来就补不回来了。

### 1.5 提示词组装：有序 section + 每轮上下文快照

- **有序 section 表**：每段有 `name` + `order` + `text`，按 order 升序拼接（identity 用负数打底，工具说明、skill 清单元数据排后）。
- **每轮变化的东西（时间、cwd、模型名、可用工具）不进 system prompt**，而是作为**运行时上下文快照**注入到本轮消息里。这是保住 prompt cache 的关键：system 前缀一变，整段缓存作废。
- **压缩 = 摘要替换**：阈值约 `min(窗口×0.8, 窗口−输出预留−64k)`；超过就生成**恰好一条**摘要消息，用 `surfaceOp.replace` 盖掉旧区间，保留尾部约 16% 原文。压缩前后要做 tool_call/tool_result 配对检查，不能在配对中间切。

### 1.6 沙箱：诚实地只承诺能做到的

DSH 的 `SandboxExecutionPolicy` 只有四个字段：`mode`（`read-only / workspace-write / danger-full-access`）、`workspaceRoot`、`additionalWritableRoots`、`sessionId`。并配一个 `enforcement: 'full' | 'partial'` 的**事实回报**——不是承诺，是后端自报的实际强度。

**Windows 上的诚实结论**（照抄它的调研结论，省你两周）：
- `WRITE_RESTRICTED` 受限令牌 + Low IL + ACL 只**约束写/删**；读、网络、进程可见性都不受控 → 恒报 `partial`。
- ACL 授权与 Low 标签在会话 dispose 后会**留在文件系统上**，等于向其他低完整性进程放宽了那棵树。
- 受限子进程用 `stdio:'pipe'` 可能直接 EPERM（命名管道），`inherit`/`ignore` 可用。
- 因此 Windows 上的正确姿势：**路径边界检查（进程内）+ 破坏性操作审批 + 可选 WSL2/Docker 兜底**，而不是追求"真沙箱"。

---

## 2. 明确不要抄的（省下的就是你的时间）

| 不抄 | 为什么 |
|---|---|
| Cordis 插件树、profile / bundle / patch 三层组合、HMR | 这是"让第三方改产品"的机制，代价是每个功能都要拆包、每处配置都要可 patch。单人自用是纯负债。 |
| 338 个包粒度的拆分 | 每包一套 package.json/README/版本号/依赖边。你自己一个包 + 几个目录就够。 |
| Web GUI + client-ui-* 70 多个包 + typert RPC 网关 | 本地 CLI 用不上；真需要界面，先做 TUI 或最简单的本地网页。 |
| 多代 JSONL generation/migration、projection cache、sqlite 查询 | 那是"已发布格式要向后兼容"的成本。你的格式可以随时改。 |
| 遥测、插件市场、账号/授权、computer-use、office、liveshare | 与"跑 agent"无关。 |
| subagent / agent-team / workflow | 很有价值，但**放在 M2**，别一开始就做（见 §5）。 |

---

## 3. 你的目标架构（单进程 TypeScript）

### 3.1 目录

```
my-harness/
  package.json                # type: module, node >= 22
  src/
    core/
      events.ts               # 事件类型 + 信封 + 版本化 header
      store.ts                # JSONL 追加/读取/撕裂尾部修复/fsync
      session.ts              # Session: append / surface / deriveMessages
      loop.ts                 # AgentLoop: turn·step 状态机、inbox、取消
      agent.ts                # Agent 门面: send / steer / abort / waitIdle
      tools/
        registry.ts           # defineTool、作用域、JSON Schema 编译
        pipeline.ts           # validate → pre → guard → run → post
        executor.ts           # 并发池、超时、批量结果归一
      prompt/
        sections.ts           # 有序 section 组装
        context.ts            # 每轮 runtime context 快照
      compact.ts              # 阈值判定 + 摘要 + replace 事件
    adapters/
      llm/{types.ts,openai.ts,anthropic.ts}
      fs/local.ts
      shell/local.ts
      sandbox/{none.ts,wsl.ts}
      approvals/cli.ts
    tools/                    # bash read write edit glob grep todo ask_user
    cli/{main.ts,headless.ts}
  test/                       # 回放测试 + 流水线单测 + 沙箱冒烟
```

### 3.2 数据流

```
用户输入 ──▶ Inbox(nextStep | nextTurn)
              │
              ▼
        AgentLoop.turn
              │
   ┌──────────┼───────────────────────────────────────────┐
   │ ① 组装    │ sections + runtime context + tools schema │
   │ ② 派生    │ deriveMessages(log) ──▶ 请求体            │
   │ ③ 流式    │ LlmAdapter.stream() ──▶ text/reasoning 实时渲染
   │           │                      └─▶ tool_call 累积成批
   │ ④ 执行    │ ToolExecutor(并发池) → pre → guard → run → post
   │ ⑤ 落盘    │ append(tool/result*) 
   └──────────┼───────────────────────────────────────────┘
              │ 有 tool_calls 或 inbox 有 nextStep ？
              ├── 是 ──▶ 回到 ②（新 step）
              └── 否 ──▶ append(turn/end) ──▶ 等待下一条输入
```

### 3.3 关键接口（可以直接照着写）

```ts
// ---------- 事件 ----------
type EventType =
  | 'turn/start' | 'turn/end' | 'step/start' | 'step/end'
  | 'user/message' | 'system/message' | 'assistant/message'
  | 'tool/call' | 'tool/result' | 'compaction' | 'approval';

interface SessionEvent<T extends EventType = EventType> {
  type: T; seq: number; time: string; data: any;
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number };
}

// ---------- LLM 适配器（唯一需要认真设计的 seam） ----------
interface LlmRequest {
  model: string;
  messages: ChatMessage[];           // system 作为第 0 条，历史由 deriveMessages 得出
  tools?: ToolSchema[];
  temperature?: number; maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  signal: AbortSignal;
}
type StreamChunk =
  | { kind: 'text'; delta: string }
  | { kind: 'reasoning'; delta: string }
  | { kind: 'tool-call'; index: number; id?: string; name?: string; argsDelta?: string }
  | { kind: 'usage'; input: number; output: number }
  | { kind: 'finish'; reason: 'stop' | 'tool-calls' | 'max-tokens' | 'error' | 'aborted'; error?: LlmError };

interface LlmAdapter {
  readonly id: string;
  stream(req: LlmRequest): AsyncIterable<StreamChunk>;
  contextWindow(model: string): number;
}

// ---------- 工具 ----------
interface ToolDef<A = unknown> {
  name: string; description: string;
  parameters: JsonSchema;                   // 由 zod/手写 schema 编译
  output: { schema: JsonSchema; render(args: A, value: unknown): ContentBlock[] };
  run(args: A, exec: ToolExec): Promise<unknown>;     // 只返回规范 value
  isConcurrencySafe?(args: A): boolean;
  timeoutMs?: number;
}
interface ToolExec { signal: AbortSignal; sessionId: string; callId: string; cwd: string }

// 流水线（简化版：三段 → 两钩子 + 一道守卫）
type PreToolDecision = { kind: 'allow' } | { kind: 'deny'; reason: string }
                     | { kind: 'ask'; displayReason: string };
type PostToolDecision = { kind: 'accept'; content?: ContentBlock[] }
                      | { kind: 'block'; feedback: string };

// ---------- 沙箱 ----------
interface SandboxPolicy { mode: 'read-only' | 'workspace-write' | 'danger-full-access';
                          workspaceRoot: string; additionalWritableRoots?: string[] }
interface Sandbox {
  confine(argv: string[], policy: SandboxPolicy): Promise<
    { argv: string[]; enforcement: 'full' | 'partial' | 'none' }>;
}
```

### 3.4 接"自己的模型或 Claude/GPT"的具体做法

一个适配器接口 + 三个实现，差异集中在三处：

| 差异点 | OpenAI 兼容（含 DeepSeek / vLLM / Ollama） | Anthropic |
|---|---|---|
| 系统提示词 | `messages[0].role='system'` | 顶层 `system` 字段 |
| 工具调用流 | `tool_calls[].function.arguments` 增量拼接（**按 index 聚合**） | `content_block_start/delta` + `input_json_delta` |
| 推理内容 | 部分模型给 `reasoning_content` | `thinking` block |
| 缓存 | 自动前缀缓存 | 显式 `cache_control` 断点 |
| 结束原因 | `finish_reason` | `stop_reason` |

实现要点：
1. **在适配器里把差异吃干净**，`loop.ts` 只见 `StreamChunk`，不见任何厂商字段。
2. **一律用 `AsyncGenerator` + `AbortSignal`**，不要用回调；取消要能穿透到 HTTP 层。
3. **错误归一**成 `{ code, status?, retryable, retryAfterMs? }`，重试策略放在 loop 外层而不是适配器内（DSH 就是这么分的：一次流 = 一次尝试，适配器不重试）。
4. 每个适配器写**契约测试**：同一份固定 chunk 序列喂进去，断言产出的 `StreamChunk` 流一致。

---

## 4. 六个容易踩的坑（抄了架构也未必躲得过）

1. **tool_calls 与 tool_results 必须严格配对**——取消、超时、模型中途崩，都要补合成结果，否则下一次请求 400。
2. **system prompt 里塞时间/路径 = 缓存全灭**。变化的放运行时上下文，稳定的放前缀。
3. **压缩不要删历史**，用 replace 区间盖住；否则 resume/fork/审计全部失真。
4. **工具结果无上限 = 迟早撑爆上下文**。第一天就做 `render` 与"超限落盘"。
5. **事件格式一经写下就难改**：header 里放 `version`，事件只加字段不改语义，`deriveMessages` 对未知事件**宁可报错也不静默跳过**（静默跳过 = 历史悄悄少一段，最难查）。
6. **Windows 上别承诺沙箱**：老实标 `enforcement: 'partial'`，用审批兜底。

---

## 5. 里程碑（按"能自己天天用"排序）

### M0 · 骨架跑通（2–4 天）
- 事件日志 + `deriveMessages` + 撕裂尾部修复
- OpenAI 兼容适配器（先把 DeepSeek/本地模型跑通）
- 四个工具：`bash`/`pwsh`、`read`、`write`+`edit`、`todo_write`
- `loop.ts` 完整 turn/step 状态机 + 取消
- REPL：流式输出、`Esc` 中断
- **验收**：让它在一个真实小项目里改一个 bug，全程可 `resume` 续跑。

### M1 · 可用（约 1 周）
- Anthropic 适配器 + 契约测试
- `fs` 边界检查（workspaceRoot 归一化、`..`/符号链接/大小写）
- 审批闸门（`ask`，一次性，不缓存）
- 压缩（阈值 + 摘要 + replace）
- `glob` / `grep`（超限落盘）
- 无头模式 `harness -p "..." --json`
- **验收**：单次会话跑到 20 万 token 不崩；拒绝写工作区外文件有明确报错。

### M2 · 好用（2–3 周，按需取舍）
- 沙箱后端：WSL2 或 Docker（`confine` 的第二个实现）
- 后台任务（`run_in_background` + `job_output`）
- 子 agent（spawn 一个独立 session，父只收回结论）
- skill 目录（`SKILL.md` 按需加载，只把 name+description 常驻）
- MCP 客户端（一个连接即一组工具，性价比最高的扩展点）
- 会话标题 / 搜索（投影的第一次真正用途）

### M3 · 平台化（可选，不设上限）
只有当你需要"别人也能给你写插件"时才做：配置文件化工具、热重载、多 profile。**不要早于 M2**。

---

## 6. 与 DSH 的对照表（查资料时用）

| 你要实现 | DSH 对应 | 抄什么 | 砍什么 |
|---|---|---|---|
| `core/events.ts` `store.ts` `session.ts` | `dsh-session` / `dsh-session-persistence-jsonl` | 事件信封、surfaceOp、只追加+fsync、尾部修复 | generation、迁移链、zstd 帧、projection cache |
| `core/loop.ts` | `dsh-agent-loop` | turn/step 语义、inbox 双队列、取消补结果 | waterfall 事件体系、request series |
| `core/tools/*` | `dsh-tools` / `dsh-tool-executor-native` | 声明式工具、value/render 分离、并发安全分类、三段钩子 | 作用域 restrict、PTC 执行器 |
| `adapters/llm/*` | `dsh-llm` / `dsh-llm-deepseek` / `dsh-llm-pi-ai` | StreamChunk 归一、错误码、适配器不重试 | replay、API extensions |
| `adapters/sandbox/*` | `dsh-sandbox` / `dsh-sandbox-local` / `dsh-sandbox-windows-acl` | `confine(argv)` 形态、`enforcement` 事实回报 | SSH provider、WSL 之外的后端 |
| `prompt/*` `compact.ts` | `dsh-system-prompt` / `dsh-compaction-basic` / `dsh-token-meter` | 有序 section、上下文快照、摘要+replace | 预算裁剪、tool-result pruner、图片定价 |

---

## 7. 用这十条自查（如果你手上已有草稿，先过一遍）

1. 内核是否只有一条真相源？还是同时维护消息数组和日志？
2. 取消之后，未执行的 tool_call 有没有补结果？
3. 一次 assistant 消息里的多个工具，是并发跑还是串行？结果是按模型顺序回收吗？
4. 工具返回值是否同时能满足"模型要文本"和"UI 要结构"？
5. 大输出有没有上限？超限后模型看到什么？
6. system prompt 里有没有每轮都在变的内容？
7. 压缩是删历史还是盖区间？
8. 事件格式改版时，老会话还能读吗？
9. 沙箱不可用时，是静默降级还是拒绝执行？
10. 审批决定被缓存了吗？（缓存 = 用户点过一次就永久放行）

---

## 8. 风险与对策

| 风险 | 对策 |
|---|---|
| 事件格式定错，后期改动成本高 | header 放 version；事件只增不改；先用三个真实任务跑一周再定版 |
| 适配器差异导致行为不一致 | 契约测试（固定 chunk 序列 → 固定输出流） |
| Windows 环境限制（沙箱、管道、路径） | 只承诺文件写效果；审批兜底；必要时 WSL2 |
| 上下文成本失控 | 第一天就做 `render` 分离 + 超限落盘 + 阈值压缩 |
| 越做越大，走向"平台" | 守住 §2 的"不抄清单"；里程碑不达标不上新层 |

---

*依据：本机安装的 DSH 0.2.2-rc.3（Node ≥ 24.9）的 `docs/architecture.zh.md`、`docs/subsystems/{core,tools,session,persistence,sandbox,system-prompt,compaction,token-meter,llm-streaming}.zh.md`、`docs/{agent-lifecycle,tool-execution-pipeline,capability-seams}.zh.md` 及 `@deepseek-ai/dsh-{agent-loop,llm,tools,session,sandbox,system-prompt,compaction}` 的 README。*
