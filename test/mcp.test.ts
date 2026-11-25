import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { HarnessError } from '../src/kernel/ids.ts';
import { McpClient } from '../src/plugins/mcp/client.ts';
import type { JsonRpcMessage } from '../src/plugins/mcp/protocol.ts';
import { registerMcpTools } from '../src/plugins/mcp/registry.ts';
import { matchMcpTools, resolveNodeMcpTools } from '../src/plugins/mcp/catalog.ts';
import { suggestionConfig, suggestMcpServers } from '../src/plugins/mcp/suggestions.ts';
import { HttpTransport } from '../src/plugins/mcp/transport.ts';
import type { Transport } from '../src/plugins/mcp/transport.ts';
import { loadMcpConfig } from '../src/plugins/mcp/config.ts';
import type { RoleSpec } from '../src/plugins/workflow/orchestrator/types.ts';
import { defineTool, ToolRegistry } from '../src/kernel/tools/registry.ts';
import type { ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';

/** 假服务端：把"发出去的请求"变成"回来的响应"，从而在不 spawn 子进程的前提下测透协议层 */
class FakeTransport implements Transport {
  sent: JsonRpcMessage[] = [];
  closed = false;
  private messageHandler: ((message: JsonRpcMessage) => void) | null = null;
  private closeHandler: ((reason: string) => void) | null = null;
  private server: (message: any) => any | null;

  constructor(server: (message: any) => any | null) {
    this.server = server;
  }

  send(message: JsonRpcMessage): void {
    this.sent.push(message);
    queueMicrotask(() => {
      const reply = this.server(message);
      if (reply) this.messageHandler?.(reply as JsonRpcMessage);
    });
  }

  onMessage(handler: (message: JsonRpcMessage) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: (reason: string) => void): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.closed = true;
  }

  crash(reason: string): void {
    this.closeHandler?.(reason);
  }

  methods(): string[] {
    return this.sent.map((message) => (message as { method?: string }).method ?? `<response>`);
  }
}

function makeServer(onListTools?: () => any) {
  return (message: any): any => {
    switch (message.method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-server', version: '1.0.0' },
          },
        };
      case 'notifications/initialized':
        return null;
      case 'tools/list':
        if (onListTools) return onListTools();
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: '回显文本',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
              },
              { name: 'fail', description: '总是失败', inputSchema: { type: 'object', properties: {} } },
            ],
          },
        };
      case 'tools/call': {
        const { name, arguments: args } = message.params;
        if (name === 'fail') {
          return {
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: '故意失败的原因' }], isError: true },
          };
        }
        return {
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: `echo: ${args.text}` }] },
        };
      }
      default:
        return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } };
    }
  };
}

function context(): ToolContext {
  return { signal: new AbortController().signal, sessionId: 's', cwd: process.cwd(), callId: 'c' };
}

test('握手顺序：initialize 成功后才发 notifications/initialized', async () => {
  const transport = new FakeTransport(makeServer());
  const client = new McpClient('fake', transport);
  await client.initialize();

  assert.deepEqual(transport.methods(), ['initialize', 'notifications/initialized']);
  assert.equal(client.protocolVersion, '2024-11-05');
  assert.equal(client.serverInfo.name, 'fake-server');
});

test('把 MCP 工具注册进本地工具表，命名带服务前缀', async () => {
  const transport = new FakeTransport(makeServer());
  const client = new McpClient('fake', transport);
  await client.initialize();

  const registry = new ToolRegistry();
  const registration = await registerMcpTools(registry, client, { server: 'fake' });

  assert.deepEqual(registration.tools, ['fake__echo', 'fake__fail']);
  assert.equal(registry.list().length, 2);
  assert.equal(registry.get('fake__echo')?.name, 'fake__echo');

  // 调用走完整流水线：校验 → 执行 → 渲染
  const result = await runTool(
    registry.get('fake__echo')!,
    { callId: 'c1', name: 'fake__echo', arguments: JSON.stringify({ text: '你好' }) },
    context(),
  );
  assert.equal(result.isError, false);
  assert.equal(result.content, 'echo: 你好');

  // 注销后工具消失
  registration.dispose();
  assert.equal(registry.get('fake__echo'), undefined);
});

test('MCP 返回 isError 时变成工具失败，而不是静默成功', async () => {
  const transport = new FakeTransport(makeServer());
  const client = new McpClient('fake', transport);
  await client.initialize();

  const registry = new ToolRegistry();
  await registerMcpTools(registry, client, { server: 'fake' });

  const result = await runTool(
    registry.get('fake__fail')!,
    { callId: 'c2', name: 'fake__fail', arguments: '{}' },
    context(),
  );
  assert.equal(result.isError, true);
  assert.match(result.content, /MCP_TOOL_ERROR/);
  assert.match(result.content, /故意失败的原因/);
});

test('JSON-RPC 错误变成带错误码的异常', async () => {
  const transport = new FakeTransport((message: any) => ({
    jsonrpc: '2.0',
    id: message.id,
    error: { code: -32601, message: '不支持' },
  }));
  const client = new McpClient('fake', transport);
  await assert.rejects(() => client.listTools(), /MCP 错误 -32601/);
});

test('超时：服务端不应答时按 MCP_TIMEOUT 失败', async () => {
  const transport = new FakeTransport((message: any) => {
    if (message.method === 'initialize') return makeServer()(message);
    return null; // 永不回应
  });
  const client = new McpClient('fake', transport);
  await client.initialize();
  await assert.rejects(
    () => client.listTools(50),
    (err: unknown) => err instanceof HarnessError && err.code === 'MCP_TIMEOUT',
  );
});

test('服务端崩溃：pending 请求失败，onClose 通知到注册方', async () => {
  const transport = new FakeTransport(makeServer());
  const client = new McpClient('fake', transport);
  await client.initialize();

  const reasons: string[] = [];
  client.onClose((reason) => reasons.push(reason));

  const pending = client.listTools(5_000);
  transport.crash('进程退出（code=1）');
  await assert.rejects(
    () => pending,
    (err: unknown) => err instanceof HarnessError && err.code === 'MCP_CLOSED',
  );
  assert.deepEqual(reasons, ['进程退出（code=1）']);

  // 关闭后再请求直接失败，不会静默挂起
  await assert.rejects(
    () => client.listTools(),
    (err: unknown) => err instanceof HarnessError && err.code === 'MCP_CLOSED',
  );
});

test('MCP 推荐：按缺失能力给候选，已安装的不重复推荐，配置片段可解析', () => {
  const browser = suggestMcpServers('需要浏览器截图');
  assert.ok(browser.some((item) => item.id === 'playwright'));
  assert.ok(!suggestMcpServers('需要浏览器截图', ['playwright']).some((item) => item.id === 'playwright'));
  const config = JSON.parse(suggestionConfig(browser[0])) as { servers: Array<{ command: string; approval: boolean }> };
  assert.equal(config.servers[0].approval, true);
  assert.ok(config.servers[0].command.length > 0);
});

test('MCP 按需匹配：浏览器/GitHub 命中，无关任务不塞工具；显式选择优先', () => {
  const infos = [
    { name: 'browser__screenshot', server: 'browser', originalName: 'screenshot', description: '打开网页并截图' },
    { name: 'github__search_issues', server: 'github', originalName: 'search_issues', description: 'Search GitHub issues and pull requests' },
    { name: 'db__query', server: 'db', originalName: 'query', description: 'Run SQL against the database' },
  ];
  assert.deepEqual(matchMcpTools('用浏览器打开网页并截图', infos), ['browser__screenshot']);
  assert.deepEqual(matchMcpTools('查一下 GitHub issue', infos), ['github__search_issues']);
  assert.deepEqual(matchMcpTools('数据库里查订单', infos), ['db__query']);
  assert.deepEqual(matchMcpTools('改一下 README 的错别字', infos), [], '无关任务不应把 MCP 工具全塞进来');

  const node = {
    id: 'n1',
    title: '实现',
    profile: 'implement',
    instruction: '改 README',
    dependsOn: [],
    role: { name: 'implement', tools: ['read'], scope: { read: ['**'], write: [] } } as RoleSpec,
  };
  assert.deepEqual(resolveNodeMcpTools({ ...node, mcpTools: ['db__query'] }, '浏览器测试', infos), ['db__query']);
  assert.deepEqual(resolveNodeMcpTools({ ...node, mcpTools: [] }, '浏览器测试', infos), [], '空数组 = 显式不用');
  assert.deepEqual(resolveNodeMcpTools({ ...node, role: { tools: ['read'], scope: { read: ['**'], write: [] }, mcpTools: ['github__search_issues'] } as RoleSpec }, '浏览器测试', infos), ['github__search_issues']);
});

/* ------------------------------- HTTP 传输 ------------------------------- */

test('HTTP 传输：initialize 拿 session id，tools/list 走 SSE，调用带 session 头', async () => {
  let sessionSeen: string | null = null;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const message = JSON.parse(body || '{}') as JsonRpcMessage & { method?: string; id?: number };
      const session = req.headers['mcp-session-id'];
      if (typeof session === 'string') sessionSeen = session;
      const json = (result: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(200, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      };
      if (message.method === 'initialize') {
        json({ protocolVersion: '2025-06-18', serverInfo: { name: 'demo', version: '1' } }, { 'mcp-session-id': 'sess-42' });
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (message.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object' } }] } })}\n\n`);
        res.end();
        return;
      }
      if (message.method === 'tools/call') {
        json({ content: [{ type: 'text', text: 'pong' }] });
        return;
      }
      json({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const transport = new HttpTransport({ url: `http://127.0.0.1:${port}/mcp`, timeoutMs: 5_000 });
  const client = new McpClient('http-demo', transport);
  try {
    await client.initialize();
    assert.equal(client.serverInfo.name, 'demo');
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['ping']);
    const result = await client.callTool('ping', {});
    assert.equal(result.content, 'pong');
    assert.equal(sessionSeen, 'sess-42', '后续请求要带 Mcp-Session-Id');
  } finally {
    client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('MCP 配置：http 服务用 url，缺 url 直接拒绝', () => {
  const dir = mkdtempSync(join(process.cwd(), '.harness', 'test-mcp-'));
  const file = join(dir, 'mcp.json');
  writeFileSync(
    file,
    JSON.stringify({ servers: [{ name: 'remote', type: 'http', url: 'http://127.0.0.1:8931/mcp', prefix: 'r' }] }),
    'utf8',
  );
  const config = loadMcpConfig(file);
  assert.equal(config.servers[0].type, 'http');
  assert.equal(config.servers[0].url, 'http://127.0.0.1:8931/mcp');
  assert.equal(config.servers[0].prefix, 'r');

  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ servers: [{ name: 'remote', type: 'http' }] }), 'utf8');
  assert.throws(() => loadMcpConfig(bad), /必须提供 url/);
});

