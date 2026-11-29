import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HarnessProfile } from '../src/plugins/core/presets/profile.ts';
import { loadProviders, resolveProvider } from '../src/plugins/core/llm/providers.ts';
import { AnthropicAdapter } from '../src/plugins/core/llm/anthropic.ts';
import { GeminiAdapter } from '../src/plugins/core/llm/gemini.ts';
import { OpenAiAdapter } from '../src/plugins/core/llm/openai.ts';
import type { LlmRequest, StreamChunk } from '../src/kernel/events.ts';

const root = join(process.cwd(), '.harness', 'test-llm');
mkdirSync(root, { recursive: true });

const baseProfile = {
  id: 'p',
  name: 'p',
  role: 'p',
  model: { provider: 'openai', model: 'gpt-test' },
  tools: { include: [] },
  scope: { read: ['**'], write: [] },
  sandbox: 'workspace-write',
  notes: '',
} as HarnessProfile;

function tempCwd(): string {
  return mkdtempSync(join(root, 'p-'));
}

async function collect(gen: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = [];
  for await (const chunk of gen) chunks.push(chunk);
  return chunks;
}

function request(model: string): LlmRequest {
  return { model, messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal };
}

test('内置 opencode/qwen/doubao 供应商', () => {
  const table = loadProviders(mkdtempSync(join(tmpdir(), 'providers-new-')), {} as NodeJS.ProcessEnv);
  assert.equal(table.providers.opencode?.baseUrl, 'https://opencode.ai/zen/v1');
  assert.equal(table.providers.qwen?.apiKeyEnv, 'DASHSCOPE_API_KEY');
  assert.equal(table.providers.doubao?.baseUrl, 'https://ark.cn-beijing.volces.com/api/v3');
});

test('供应商配置：内置合并、文件覆盖、env 密钥与 baseUrl 覆盖', () => {
  const cwd = tempCwd();
  mkdirSync(join(cwd, '.harness'), { recursive: true });
  writeFileSync(
    join(cwd, '.harness', 'providers.json'),
    JSON.stringify({
      defaultProvider: 'local',
      providers: {
        local: { kind: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', allowNoKey: true },
        custom: { kind: 'anthropic', baseUrl: 'https://example.test', apiKeyEnv: 'CUSTOM_KEY' },
      },
    }),
  );
  const table = loadProviders(cwd, { CUSTOM_KEY: 'secret' } as NodeJS.ProcessEnv);
  assert.equal(table.defaultProvider, 'local');
  assert.equal(table.providers.local.baseUrl, 'http://127.0.0.1:9999/v1');

  const localProfile = { ...baseProfile, model: { ...baseProfile.model, provider: 'local' } } as HarnessProfile;
  const local = resolveProvider(table, localProfile, {} as NodeJS.ProcessEnv);
  assert.equal(local.allowNoKey, true);
  assert.equal(local.apiKey, '');

  const customProfile = { ...baseProfile, model: { provider: 'custom', model: 'claude-test' } } as HarnessProfile;
  const custom = resolveProvider(table, customProfile, { CUSTOM_KEY: 'secret' } as NodeJS.ProcessEnv);
  assert.equal(custom.kind, 'anthropic');
  assert.equal(custom.apiKey, 'secret');

  const override = resolveProvider(
    table,
    { ...baseProfile, model: { ...baseProfile.model, baseUrl: 'https://proxy.test/v1' } } as HarnessProfile,
    { OPENAI_API_KEY: 'x' } as NodeJS.ProcessEnv,
  );
  assert.equal(override.baseUrl, 'https://proxy.test/v1');

  const legacyEnv = resolveProvider(
    table,
    baseProfile,
    { OPENAI_API_KEY: 'x', HARNESS_BASE_URL: 'https://legacy.test/v1' } as NodeJS.ProcessEnv,
  );
  assert.equal(legacyEnv.baseUrl, 'https://legacy.test/v1', '保留 HARNESS_BASE_URL 兼容');
});

test('OpenAI 兼容：本地端点允许无 key，流式文本/用量', async () => {
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined, '无 key 时不应发送 Authorization');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const adapter = new OpenAiAdapter({ baseUrl: `http://127.0.0.1:${port}/v1`, allowNoKey: true });
    const chunks = await collect(adapter.stream(request('local-model')));
    assert.equal(chunks.find((chunk) => chunk.kind === 'text')?.kind === 'text' && (chunks.find((chunk) => chunk.kind === 'text') as { delta: string }).delta, 'hello');
    assert.equal(chunks.find((chunk) => chunk.kind === 'usage')?.kind, 'usage');
    assert.deepEqual(chunks.find((chunk) => chunk.kind === 'finish'), { kind: 'finish', reason: 'stop' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Anthropic 原生：tool_use 增量与 usage/finish', async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = [
      ['message_start', { type: 'message_start', message: { usage: { input_tokens: 10 } } }],
      ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read' } }],
      ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } }],
      ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }],
      ['message_stop', { type: 'message_stop' }],
    ];
    for (const [event, data] of frames) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const adapter = new AnthropicAdapter({ apiKey: 'k', baseUrl: `http://127.0.0.1:${port}` });
    const chunks = await collect(adapter.stream(request('claude-test')));
    const toolStart = chunks.find((chunk) => chunk.kind === 'tool-call' && chunk.name === 'read') as
      | { name: string }
      | undefined;
    const toolArgs = chunks
      .filter((chunk) => chunk.kind === 'tool-call')
      .map((chunk) => (chunk.kind === 'tool-call' ? chunk.argumentsDelta ?? '' : ''))
      .join('');
    assert.equal(toolStart?.name, 'read');
    assert.equal(toolArgs, '{"path":"a"}');
    assert.deepEqual(chunks.find((chunk) => chunk.kind === 'usage'), { kind: 'usage', input: 10, output: 5 });
    assert.deepEqual(chunks.at(-1), { kind: 'finish', reason: 'tool-calls' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Gemini 原生：文本、usage 与 finish', async () => {
  const server = createServer((req, res) => {
    assert.match(req.url ?? '', /v1beta\/models\/gemini-test:streamGenerateContent/);
    assert.match(req.url ?? '', /key=test-key/);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 },
    })}\n\n`);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const adapter = new GeminiAdapter({ apiKey: 'test-key', baseUrl: `http://127.0.0.1:${port}` });
    const chunks = await collect(adapter.stream(request('gemini-test')));
    assert.deepEqual(chunks.find((chunk) => chunk.kind === 'text'), { kind: 'text', delta: 'hi' });
    assert.deepEqual(chunks.find((chunk) => chunk.kind === 'usage'), { kind: 'usage', input: 3, output: 2 });
    assert.deepEqual(chunks.at(-1), { kind: 'finish', reason: 'stop' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
