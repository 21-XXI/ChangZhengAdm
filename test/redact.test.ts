import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { redactDeep, redactSecrets } from '../src/kernel/redact.ts';
import { Session } from '../src/kernel/session.ts';
import { SessionStore } from '../src/kernel/store.ts';
import { LessonStore } from '../src/plugins/memory/lesson-store.ts';
import { MemoryStore } from '../src/plugins/memory/store.ts';
import type { EpisodeSeed } from '../src/plugins/memory/types.ts';

const root = join(process.cwd(), '.harness', 'test-redact');
mkdirSync(root, { recursive: true });
function tempDir(): string {
  return mkdtempSync(join(root, 'r-'));
}

test('脱敏：常见凭据会被替换', () => {
  const text = [
    'OPENAI=sk-abcdefghijklmnopqrstuvwxyz012345',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    'API_KEY=super-secret-value-123',
    '{"api_key":"another-secret-value"}',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEA',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const out = redactSecrets(text);
  assert.ok(!out.includes('sk-abcdefghijklmnopqrstuvwxyz012345'));
  assert.ok(!out.includes('abcdefghijklmnopqrstuvwxyz'));
  assert.ok(!out.includes('super-secret-value-123'));
  assert.ok(!out.includes('another-secret-value'));
  assert.ok(!out.includes('MIIEowIBAAKCAQEA'));
  assert.match(out, /REDACTED/);

  const nested = redactDeep({ a: 'token sk-abcdefghijklmnopqrstuvwxyz012345', b: ['API_KEY=super-secret-value-123'] });
  assert.ok(!JSON.stringify(nested).includes('sk-abcdefghijklmnopqrstuvwxyz012345'));
});

test('session：落盘副本脱敏，内存事件保持原样，重开后读到脱敏内容', () => {
  const dir = tempDir();
  const store = new SessionStore(join(dir, 'sessions'));
  const session = Session.create(store, { cwd: dir, model: 'mock' });
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  session.append('tool/result', { callId: 'c1', name: 'shell', content: `token=${secret}`, isError: false });
  session.flush();

  const raw = readFileSync(store.filePath(session.id), 'utf8');
  assert.ok(!raw.includes(secret), '磁盘上不能有明文密钥');
  assert.match(raw, /REDACTED/);
  const inMemory = session.events.find((event) => event.type === 'tool/result');
  assert.match(String(inMemory?.data.content), new RegExp(secret), '内存里保留原文供 UI 查看');

  const reopened = Session.open(store, session.id);
  const loaded = reopened.events.find((event) => event.type === 'tool/result');
  assert.ok(!String(loaded?.data.content).includes(secret), '重新加载得到脱敏内容');
});

test('memory：Episode 落盘脱敏且哈希链仍可验证', () => {
  const dir = tempDir();
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  const store = new MemoryStore({ root: dir, fsync: false, retentionDays: 0 });
  const seed = {
    episodeId: 'ep_1',
    ts: '2026-01-01T00:00:00.000Z',
    sessionId: 's1',
    signature: 'sig',
    learnable: true,
    evidence: 'strong',
    task: { brief: `用 ${secret} 调接口` },
    outcome: { status: 'verified', tokens: { input: 1, output: 1 } },
    actions: { steps: 1, tools: [], filesChanged: [], retries: 0 },
    reward: { scalar: 1 },
  } as unknown as EpisodeSeed;
  store.append(seed);
  store.close();

  const raw = readFileSync(join(dir, 'episodes', '2026-01-01.jsonl'), 'utf8');
  assert.ok(!raw.includes(secret), 'Episode 磁盘上不能有明文密钥');
  assert.match(raw, /REDACTED/);

  const reopened = new MemoryStore({ root: dir, fsync: false, retentionDays: 0 });
  assert.equal(reopened.corrupted, false, '脱敏后的哈希链仍要能验证');
  assert.match(reopened.list()[0].task?.brief ?? '', /REDACTED/);
  reopened.close();
});

test('memory：Lesson 落盘脱敏且哈希链仍可验证', () => {
  const dir = tempDir();
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz012345';
  const store = new LessonStore({ root: dir, fsync: false });
  store.append({
    kind: 'env-fact',
    text: `接口密钥是 ${secret}`,
    signature: '*',
    appliesTo: [],
    confidence: 0.8,
    ttlDays: 30,
    sourceEpisodes: [],
  });
  const raw = readFileSync(join(dir, 'lessons.jsonl'), 'utf8');
  assert.ok(!raw.includes(secret));
  assert.match(raw, /REDACTED/);
  store.close();

  const reopened = new LessonStore({ root: dir, fsync: false });
  assert.equal(reopened.isCorrupted, false, '脱敏后的哈希链仍要能验证');
  assert.match(reopened.list()[0].text, /REDACTED/);
  reopened.close();
});
