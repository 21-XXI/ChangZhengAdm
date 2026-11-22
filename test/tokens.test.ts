import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateConversation, estimateTokens, TokenMeter } from '../src/kernel/tokens.ts';

test('CJK 比等长 ASCII 更贵', () => {
  assert.equal(estimateTokens('abcd'), 1);
  assert.ok(estimateTokens('中文中文') > estimateTokens('abcd') * 3);
});

test('工具 schema 也计入预算', () => {
  const base = estimateConversation([{ role: 'user', content: 'hi' }], []);
  const withTools = estimateConversation([{ role: 'user', content: 'hi' }], [
    {
      name: 'read',
      description: '读取工作区内一个文本文件',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ]);
  assert.ok(withTools > base);
});

test('usage 定锚、增量按估算累加、reset 后回到纯估算', () => {
  const meter = new TokenMeter();
  const messages = [
    { role: 'user' as const, content: 'a' },
    { role: 'assistant' as const, content: 'b' },
  ];

  assert.equal(meter.pressure(messages, [], 1000).source, 'estimate-only');

  meter.recordUsage(500, 10, messages.length);
  const anchored = meter.pressure(messages, [], 1000);
  assert.equal(anchored.source, 'usage-baseline');
  assert.equal(anchored.estimated, 500);
  assert.ok(Math.abs(anchored.ratio - 0.5) < 1e-9);

  const grown = meter.pressure([...messages, { role: 'user' as const, content: '新增的一段很长的问题'.repeat(10) }], [], 1000);
  assert.equal(grown.source, 'usage-baseline');
  assert.ok(grown.estimated > 500);

  meter.reset();
  assert.equal(meter.pressure(messages, [], 1000).source, 'estimate-only');
});

