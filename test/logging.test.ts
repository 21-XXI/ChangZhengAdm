import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Logger } from '../src/kernel/logging.ts';

const root = join(process.cwd(), '.harness', 'test-logging');
mkdirSync(root, { recursive: true });

test('结构化日志：JSONL、级别过滤、落盘脱敏', () => {
  const dir = mkdtempSync(join(root, 'log-'));
  const file = join(dir, 'harness.jsonl');
  const logger = new Logger({ file, level: 'info' });
  logger.debug('debug.event', { n: 1 });
  logger.info('turn.start', { sessionId: 's1', secret: 'sk-abcdefghijklmnopqrstuvwxyz012345' });
  logger.error('boom', { message: 'bad' });

  const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 2, 'debug 应被过滤');
  assert.equal(lines[0].event, 'turn.start');
  assert.equal(lines[0].level, 'info');
  assert.ok(!JSON.stringify(lines[0]).includes('sk-abcdefghijklmnopqrstuvwxyz012345'), '日志字段也要脱敏');
  assert.match(String(lines[0].secret), /REDACTED/);
  assert.equal(lines[1].level, 'error');
});

test('结构化日志：按大小轮转，只保留 .1', () => {
  const dir = mkdtempSync(join(root, 'rotate-'));
  const file = join(dir, 'harness.jsonl');
  const logger = new Logger({ file, maxBytes: 64 * 1024 });
  for (let index = 0; index < 100; index++) {
    logger.info('bulk', { index, text: 'x'.repeat(1200) });
  }
  assert.equal(existsSync(`${file}.1`), true, '超过阈值应轮转出 .1');
  assert.ok(readFileSync(file, 'utf8').length < 64 * 1024);
});
