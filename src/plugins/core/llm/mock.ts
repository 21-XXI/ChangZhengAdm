/**
 * Mock 适配器：不联网也能把 loop / 工具 / 落盘 / 回放整条链路跑通。
 * 它的存在本身就是一条纪律 —— 内核必须能在没有网络、没有 key 的情况下被测。
 */

import type { LlmAdapter, LlmRequest, StreamChunk } from '../../../kernel/events.ts';

export type MockResponder = (req: LlmRequest) => StreamChunk[] | Promise<StreamChunk[]>;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class MockAdapter implements LlmAdapter {
  readonly id = 'mock';
  private responder: MockResponder;
  calls = 0;

  constructor(responder: MockResponder) {
    this.responder = responder;
  }

  async *stream(req: LlmRequest): AsyncGenerator<StreamChunk, void, unknown> {
    this.calls++;
    const chunks = await this.responder(req);
    for (const chunk of chunks) {
      await delay(2);
      yield chunk;
    }
  }
}

/** 演示脚本：第一轮要求读 package.json，第二轮根据工具结果收尾。 */
export const demoResponder: MockResponder = (req) => {
  const last = req.messages[req.messages.length - 1];

  if (last && last.role === 'tool') {
    const preview = last.content.split('\n').slice(0, 6).join('\n');
    return [
      { kind: 'text', delta: '读到了，内容开头是：\n\n' },
      { kind: 'text', delta: preview + '\n\n' },
      { kind: 'text', delta: '（这是 mock 适配器，没有真的调用模型。）' },
      { kind: 'usage', input: 120, output: 30 },
      { kind: 'finish', reason: 'stop' },
    ];
  }

  return [
    { kind: 'reasoning', delta: '先看看项目是什么。' },
    { kind: 'text', delta: '我先读一下项目配置。' },
    {
      kind: 'tool-call',
      index: 0,
      id: 'call_demo_001',
      name: 'read',
      argumentsDelta: JSON.stringify({ path: 'package.json' }),
    },
    { kind: 'usage', input: 80, output: 24 },
    { kind: 'finish', reason: 'tool-calls' },
  ];
};

