/**
 * 契约层：会话事件、模型消息、流式分片。
 *
 * 两条铁律（照 DSH 的结论抄的）：
 * 1. 模型可见即已记录 —— 任何能进模型上下文的东西，必须先落成事件。
 * 2. 事件只追加、不改语义 —— 只允许新增字段，老会话始终可读。
 */

/** 会话格式版本。改格式时 +1，并在 store 里做兼容分支。 */
export const SESSION_FORMAT_VERSION = 1;

/** 模式 id 由模式插件注册；内核只把它当字符串，不认识具体模式。 */
export type ModeId = string;

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** 工具调用块：挂在 assistant 消息上，arguments 是**原始 JSON 串**（可能被模型写坏，所以要留原文）。 */
export interface ToolCallBlock {
  id: string;
  name: string;
  arguments: string;
}

/** 落在事件日志里的规范化消息。刻意保持厂商无关。 */
export interface ChatMessage {
  role: Role;
  content: string;
  toolCalls?: ToolCallBlock[];
  toolCallId?: string;
}

/** surface 操作：append 进"模型可见面"；replace 把一段区间从可见面里盖掉（压缩用，不删历史）。 */
export type SurfaceOp = 'append' | { op: 'replace'; startSeq: number; endSeq: number };

export interface SessionEvent<T = any> {
  type: string;
  seq: number;
  time: string;
  data: T;
  surfaceOp?: SurfaceOp;
}

export interface SessionMeta {
  version: number;
  id: string;
  createdAt: string;
  cwd: string;
  model?: string;
  /** 工作区记录 id（新会话必填；老会话可能没有）。归属校验见 core/workspace.ts */
  workspaceId?: string;
  /** 工作模式 id（standard / long-horizon / ptc，由模式插件注册） */
  mode?: ModeId;
  /** 编排器派生的节点会话：不是用户开的对话，侧栏不展示 */
  internal?: boolean;
  /** 派生它的会话 id（长程任务里是编排会话） */
  parentSessionId?: string;
}

/* ------------------------------- 事件载荷 ------------------------------- */

export type TurnEndReason =
  | { kind: 'complete' }
  | { kind: 'aborted'; reason: string }
  | { kind: 'error'; message: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface TurnStartData {
  turn: number;
}
export interface TurnEndData {
  turn: number;
  reason: TurnEndReason;
}
export interface StepStartData {
  turn: number;
  step: number;
}
export interface StepEndData {
  turn: number;
  step: number;
}
export interface UserMessageData {
  content: string;
  /** user = 用户直接输入；steer = 运行中插入；answer = 对提问的回答 */
  source?: 'user' | 'steer' | 'answer';
}
export interface SystemMessageData {
  content: string;
}
export interface AssistantMessageData {
  turn: number;
  step: number;
  message: ChatMessage;
  usage?: Usage;
  /** 被中断时保留已交付前缀，且不带 toolCalls（不完整的一批工具调用不能入历史） */
  interrupted?: boolean;
}
export interface ToolCallData {
  callId: string;
  name: string;
  arguments: string;
}
export interface ToolResultData {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
  meta?: Record<string, unknown>;
}
export interface CompactionData {
  summary: string;
  replacedFrom: number;
  replacedTo: number;
}

/* ------------------------------ 流式分片 ------------------------------- */

export type FinishReason = 'stop' | 'tool-calls' | 'max-tokens' | 'error' | 'aborted';

export type StreamChunk =
  | { kind: 'text'; delta: string }
  | { kind: 'reasoning'; delta: string }
  | { kind: 'tool-call'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { kind: 'usage'; input: number; output: number }
  | { kind: 'finish'; reason: FinishReason; error?: LlmErrorInfo };

export interface LlmErrorInfo {
  code: string;
  message: string;
  status?: number;
  retryable?: boolean;
  retryAfterMs?: number;
}

/* ------------------------------- 工具 ------------------------------- */

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LlmRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSchema[];
  temperature?: number;
  maxTokens?: number;
  /** OpenAI 兼容的 reasoning_effort；缺省时不传，交给模型默认 */
  reasoningEffort?: 'low' | 'medium' | 'high';
  signal: AbortSignal;
}

export interface LlmAdapter {
  readonly id: string;
  stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown>;
  contextWindow?(model: string): number;
}
