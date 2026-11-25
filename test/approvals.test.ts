import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApprovalHooks } from '../src/kernel/approvals.ts';
import { AllowlistStore, deriveAllowMatch, ruleMatches } from '../src/kernel/allowlist.ts';
import { createPermissionHooks } from '../src/kernel/permissions.ts';
import type { PermissionMode } from '../src/kernel/settings.ts';
import type { ToolCallInput, ToolContext } from '../src/kernel/tools/pipeline.ts';
import { runTool } from '../src/kernel/tools/pipeline.ts';
import { defineTool } from '../src/kernel/tools/registry.ts';

function context(): ToolContext {
  return {
    signal: new AbortController().signal,
    sessionId: 'sess_test',
    cwd: process.cwd(),
    callId: 'call_1',
  };
}

const shellTool = defineTool<{ command: string }>({
  name: 'shell',
  description: '执行命令',
  parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  requiresApproval: true,
  run: async (args) => ({ ran: args.command }),
});

const readTool = defineTool<{ path: string }>({
  name: 'read',
  description: '读文件',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  run: async (args) => ({ path: args.path }),
});

function call(name: string, args: Record<string, unknown>): ToolCallInput {
  return { callId: `call_${name}`, name, arguments: JSON.stringify(args) };
}

test('策略 deny：直接拒绝，不打扰用户', async () => {
  let asked = 0;
  const hooks = createApprovalHooks({
    policy: 'deny',
    handler: async () => {
      asked++;
      return 'allowed-once';
    },
  });
  const result = await runTool(shellTool, call('shell', { command: 'rm -rf build' }), context(), hooks);
  assert.equal(result.isError, true);
  assert.match(result.content, /TOOL_DENIED/);
  assert.equal(asked, 0);
});

test('没有审批通道 = 拒绝（绝不静默放行）', async () => {
  const hooks = createApprovalHooks({});
  const result = await runTool(shellTool, call('shell', { command: 'ls' }), context(), hooks);
  assert.equal(result.isError, true);
  assert.match(result.content, /APPROVAL_UNAVAILABLE/);
});

test('权限模式：只读拒绝 shell/写，完全访问自动放行，工作区可写走审批', async () => {
  let mode: PermissionMode = 'read-only';
  const hooks = createPermissionHooks(createApprovalHooks({ handler: async () => 'allowed-once' }), () => mode);

  const readOnly = await runTool(shellTool, call('shell', { command: 'ls' }), context(), hooks);
  assert.equal(readOnly.isError, true);
  assert.match(readOnly.content, /只读/);

  const read = await runTool(readTool, call('read', { path: 'a.ts' }), context(), hooks);
  assert.equal(read.isError, false, '只读仍可读');

  mode = 'danger-full-access';
  const auto = await runTool(shellTool, call('shell', { command: 'pnpm test' }), context(), hooks);
  assert.equal(auto.isError, false, '完全访问不再逐次询问');

  mode = 'workspace-write';
  const asked = await runTool(shellTool, call('shell', { command: 'pnpm test' }), context(), hooks);
  assert.equal(asked.isError, false, '工作区可写走审批并允许一次');
});

test('allowed-once 放行；rejected 拒绝', async () => {
  const allow = createApprovalHooks({ handler: async () => 'allowed-once' });
  const ok = await runTool(shellTool, call('shell', { command: 'echo hi' }), context(), allow);
  assert.equal(ok.isError, false);

  const reject = createApprovalHooks({ handler: async () => 'rejected' });
  const denied = await runTool(shellTool, call('shell', { command: 'echo hi' }), context(), reject);
  assert.equal(denied.isError, true);
  assert.match(denied.content, /TOOL_DENIED/);
});

test('决定不缓存：每次调用都要重新问', async () => {
  let asked = 0;
  const hooks = createApprovalHooks({
    handler: async () => {
      asked++;
      return 'allowed-once';
    },
  });
  await runTool(shellTool, call('shell', { command: 'echo 1' }), context(), hooks);
  await runTool(shellTool, call('shell', { command: 'echo 2' }), context(), hooks);
  assert.equal(asked, 2, '两次调用必须问两次');
});

test('不需要批准的工具不会被拦', async () => {
  let asked = 0;
  const hooks = createApprovalHooks({
    handler: async () => {
      asked++;
      return 'rejected';
    },
  });
  const result = await runTool(readTool, call('read', { path: 'a.txt' }), context(), hooks);
  assert.equal(result.isError, false);
  assert.equal(asked, 0);
});

/* ------------------------------- 审批白名单 ------------------------------- */

function tempAllowlist(): AllowlistStore {
  const dir = mkdtempSync(join(process.cwd(), '.harness', 'allow-'));
  return new AllowlistStore(join(dir, 'approvals.json'));
}

test('白名单：前缀命中直接放行；未命中仍问；--deny-exec 压过白名单', async () => {
  const store = tempAllowlist();
  store.add({ tool: 'shell', match: 'pnpm test' });

  let asked = 0;
  const hooks = createApprovalHooks({
    allowlist: store,
    handler: async () => {
      asked++;
      return 'rejected';
    },
  });
  const allowed = await runTool(shellTool, call('shell', { command: 'pnpm test --watch' }), context(), hooks);
  assert.equal(allowed.isError, false);
  assert.equal(asked, 0, '白名单命中不应弹审批');

  const other = await runTool(shellTool, call('shell', { command: 'rm -rf dist' }), context(), hooks);
  assert.equal(other.isError, true);
  assert.equal(asked, 1, '不命中的命令仍要问');

  const denyHooks = createApprovalHooks({
    policy: 'deny',
    allowlist: store,
    handler: async () => 'allowed-once',
  });
  const denied = await runTool(shellTool, call('shell', { command: 'pnpm test' }), context(), denyHooks);
  assert.equal(denied.isError, true, '--deny-exec 不能被白名单绕过');
  assert.match(denied.content, /TOOL_DENIED/);
});

test('强制逐次审批：隔离不完整时白名单不得跳过 shell', async () => {
  const store = tempAllowlist();
  store.add({ tool: 'shell', match: 'echo hi' });
  let asked = 0;
  const hooks = createApprovalHooks({
    allowlist: store,
    forceAskFor: (tool) => (tool === 'shell' ? '沙箱隔离不完整' : null),
    handler: async (request) => {
      asked += 1;
      assert.match(request.displayReason, /沙箱隔离不完整/);
      return 'rejected';
    },
  });
  const result = await runTool(shellTool, call('shell', { command: 'echo hi' }), context(), hooks);
  assert.equal(result.isError, true);
  assert.equal(asked, 1, '即使命中白名单也必须逐次询问');
});

test('强制逐次审批：其他工具不受影响', async () => {
  const store = tempAllowlist();
  store.add({ tool: 'shell', match: 'echo hi' });
  let asked = 0;
  const hooks = createApprovalHooks({
    allowlist: store,
    forceAskFor: (tool) => (tool === 'shell' ? '沙箱隔离不完整' : null),
    handler: async () => {
      asked += 1;
      return 'allowed-once';
    },
  });
  const result = await runTool(shellTool, call('shell', { command: 'echo hi' }), context(), hooks);
  assert.equal(result.isError, false);
  assert.equal(asked, 1);
});

test('白名单存储：去重、持久化、删除；路径规则精确匹配', () => {
  const store = tempAllowlist();
  const rule = store.add({ tool: 'shell', match: 'ls -la' });
  assert.equal(store.add({ tool: 'shell', match: 'ls -la' }).id, rule.id, '重复规则不重复入库');
  store.add({ tool: 'write', match: 'src/a.ts' });

  const reopened = new AllowlistStore(store.file);
  assert.equal(reopened.list().length, 2, '重新打开仍在');
  assert.ok(reopened.match('shell', { command: 'ls -la' }));
  assert.equal(reopened.match('shell', { command: 'ls' }), null);
  assert.ok(reopened.match('write', { path: 'src/a.ts' }));

  assert.equal(reopened.remove(rule.id), true);
  assert.equal(reopened.remove(rule.id), false);
  assert.equal(new AllowlistStore(store.file).list().length, 1);

  assert.equal(deriveAllowMatch('shell', { command: 'git status' }), 'git status');
  assert.equal(deriveAllowMatch('read', { path: 'a.ts' }), 'a.ts');
  assert.equal(deriveAllowMatch('todo', {}), null);
  assert.equal(ruleMatches({ tool: 'shell', match: 'pnpm test' }, 'shell', { command: 'pnpm testing' }), false, '前缀必须在空格处断开');
});

