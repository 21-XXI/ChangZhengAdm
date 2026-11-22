/**
 * 每轮运行时上下文。
 *
 * 默认关闭（HARNESS_TURN_CONTEXT=1 开启）。原因写在注释里而不是嘴上：
 * 把它拼进系统提示词 = 每轮一个新前缀 = prompt cache 全灭。
 * 真需要时正确做法是追加到历史尾部（新内容不影响已有前缀），这里演示追加为 system/message。
 */

export interface TurnContextInput {
  now?: Date;
  turn: number;
}

export function renderTurnContext(input: TurnContextInput): string {
  const now = input.now ?? new Date();
  return `<!-- 运行时上下文：第 ${input.turn} 轮，${now.toISOString()} -->`;
}
