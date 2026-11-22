/**
 * 中断修复：进程被杀 / Ctrl+C 硬退出后，日志里可能留下
 *   - 有 assistant(toolCalls) 但没有 tool/result
 *   - 有 step/start 没有 step/end
 *   - 有 turn/start 没有 turn/end
 *
 * 这些都会让"模型可见面"出现未配对的 tool 调用，下一次请求直接 400。
 * 修复原则：**只追加，不改既有事件**；拿不准的结果一律记成 TOOL_OUTCOME_UNKNOWN，
 * 因为进程死掉时我们确实不知道那次调用有没有产生副作用（不能瞎说它没执行过）。
 */

import type { Session } from './session.ts';
import type { ChatMessage } from './events.ts';

export interface RepairAction {
  kind: 'tool-result' | 'step-end' | 'turn-end';
  detail: string;
}

export interface RepairReport {
  repaired: boolean;
  actions: RepairAction[];
}

export function repairSession(session: Session): RepairReport {
  const events = session.events;
  const actions: RepairAction[] = [];

  // 1) 找出没有结果的工具调用
  const resultIds = new Set<string>();
  for (const event of events) {
    if (event.type === 'tool/result') resultIds.add(event.data.callId as string);
  }

  const orphanCalls: Array<{ callId: string; name: string; turn: number; step: number }> = [];
  for (const event of events) {
    if (event.type !== 'assistant/message') continue;
    const message = event.data.message as ChatMessage;
    for (const call of message.toolCalls ?? []) {
      if (resultIds.has(call.id)) continue;
      orphanCalls.push({
        callId: call.id,
        name: call.name,
        turn: event.data.turn as number,
        step: event.data.step as number,
      });
    }
  }

  // 2) 找出未闭合的 turn / step
  let openTurn: { turn: number; step: number } | null = null;
  for (const event of events) {
    if (event.type === 'turn/start') openTurn = { turn: event.data.turn as number, step: 0 };
    else if (event.type === 'step/start' && openTurn) openTurn.step = event.data.step as number;
    else if (event.type === 'step/end' && openTurn) openTurn.step = 0;
    else if (event.type === 'turn/end') openTurn = null;
  }

  for (const call of orphanCalls) {
    session.append('tool/result', {
      callId: call.callId,
      name: call.name,
      content: `[TOOL_OUTCOME_UNKNOWN] 进程中断，这次调用（${call.name}）的结果没有落盘；它可能已执行、也可能没执行，请先核实再决定是否重试。`,
      isError: true,
    });
    actions.push({ kind: 'tool-result', detail: `${call.name}(${call.callId})` });
  }

  if (openTurn) {
    if (openTurn.step > 0) {
      session.append('step/end', { turn: openTurn.turn, step: openTurn.step });
      actions.push({ kind: 'step-end', detail: `turn ${openTurn.turn} step ${openTurn.step}` });
    }
    session.append('turn/end', { turn: openTurn.turn, reason: { kind: 'aborted', reason: 'recovered' } });
    actions.push({ kind: 'turn-end', detail: `turn ${openTurn.turn}` });
  }

  if (actions.length > 0) {
    session.flush(true);
  }

  return { repaired: actions.length > 0, actions };
}
