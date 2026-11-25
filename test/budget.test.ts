import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '../src/kernel/agent.ts';
import type { StreamChunk } from '../src/kernel/events.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { ToolRegistry } from '../src/kernel/tools/registry.ts';
import type { PricingTable } from '../src/kernel/pricing.ts';

const root = join(process.cwd(), '.harness', 'test-budget');
mkdirSync(root, { recursive: true });

function store(): SessionStore {
  return new SessionStore(mkdtempSync(join(root, 'b-')));
}

function adapter(chunks: StreamChunk[]) {
  return {
    id: 'scripted',
    async *stream() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

test('预算：超过 maxTokens 时结束本轮并写明原因', async () => {
  const session = Session.create(store(), { cwd: process.cwd(), model: 'mock' });
  session.append('system/message', { content: 'sys' });
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm: adapter([
      { kind: 'text', delta: '一半' },
      { kind: 'usage', input: 100, output: 10 },
      { kind: 'finish', reason: 'stop' },
    ]),
    model: 'mock',
    budget: { maxTokens: 50 },
  });
  await agent.send('hi');
  const result = agent.lastTurn!;
  assert.equal(result.reason.kind, 'error');
  assert.match(result.reason.kind === 'error' ? result.reason.message : '', /预算超限/);
  const end = session.events.find((event) => event.type === 'turn/end');
  assert.equal((end?.data.reason as { kind: string }).kind, 'error');
});

test('预算：按定价折算美元，超过 maxCostUsd 同样拦截', async () => {
  const session = Session.create(store(), { cwd: process.cwd(), model: 'expensive' });
  session.append('system/message', { content: 'sys' });
  const pricing: PricingTable = {
    models: { expensive: { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 } },
  };
  const agent = new Agent({
    session,
    registry: new ToolRegistry(),
    llm: adapter([
      { kind: 'usage', input: 20, output: 0 },
      { kind: 'finish', reason: 'stop' },
    ]),
    model: 'expensive',
    pricing,
    budget: { maxCostUsd: 0.000001 },
  });
  await agent.send('hi');
  const reason = agent.lastTurn!.reason;
  assert.equal(reason.kind, 'error');
  assert.match(reason.kind === 'error' ? reason.message : '', /\$|预算超限/);
});
