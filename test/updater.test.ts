'use strict';

/**
 * 自动更新的单元测试：版本比较、清单校验、本地清单读取、本地载荷下载与校验。
 * 不联网 —— URL 用本地文件模拟，sha256 也是现算的。
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const updater = require('../desktop/app/updater.js');

const root = join(process.cwd(), '.harness', 'test-updater');
mkdirSync(root, { recursive: true });

test('版本比较：主次修订、预发布、非法版本', () => {
  assert.equal(updater.compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(updater.compareVersions('1.2.4', '1.2.3'), 1);
  assert.equal(updater.compareVersions('1.3.0', '1.2.9'), 1);
  assert.equal(updater.compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(updater.compareVersions('1.0.0', '1.0.0-beta'), 1);
  assert.equal(updater.compareVersions('1.0.0-beta', '1.0.0'), -1);
  assert.equal(updater.isNewer('0.1.1', '0.1.0'), true);
  assert.equal(updater.isNewer('0.1.0', '0.1.0'), false);
  assert.equal(updater.isNewer('0.0.9', '0.1.0'), false);
  assert.equal(updater.parseVersion('v0.2.0-rc.1').pre, 'rc.1');
  assert.equal(updater.parseVersion('not-a-version'), null);
});

test('清单校验：合法清单通过，缺 url / 坏 sha256 / 坏版本都拒绝', () => {
  const good = {
    version: '0.1.1',
    notes: '修复托盘',
    url: 'ChangZheng ADM Setup 0.1.1.exe',
    sha256: 'a'.repeat(64),
    size: 123,
  };
  const manifest = updater.validateManifest(good);
  assert.equal(manifest.version, '0.1.1');
  assert.equal(manifest.size, 123);

  assert.throws(() => updater.validateManifest({ ...good, version: 'x' }), /version/);
  assert.throws(() => updater.validateManifest({ ...good, url: '' }), /url/);
  assert.throws(() => updater.validateManifest({ ...good, sha256: 'abc' }), /sha256/);
  assert.throws(() => updater.validateManifest(null), /JSON 对象/);
});

test('从本地文件读清单（路径和 file:// 都支持）', async () => {
  const dir = mkdtempSync(join(root, 'feed-'));
  const payload = join(dir, 'payload.bin');
  writeFileSync(payload, 'payload', 'utf8');
  const manifest = {
    version: '0.2.0',
    url: payload,
    sha256: createHash('sha256').update('payload').digest('hex'),
    size: 7,
  };
  const file = join(dir, 'latest.json');
  writeFileSync(file, JSON.stringify(manifest), 'utf8');

  const fromPath = await updater.fetchManifest(file);
  assert.equal(fromPath.version, '0.2.0');
  const fromUrl = await updater.fetchManifest('file:///' + file.replace(/\\/g, '/'));
  assert.equal(fromUrl.url, payload);
});

test('下载更新：本地载荷复制并通过 sha256/大小校验', async () => {
  const dir = mkdtempSync(join(root, 'download-'));
  const payload = join(dir, 'payload.exe');
  const body = 'fake-installer-bytes';
  writeFileSync(payload, body, 'utf8');
  const manifest = {
    version: '0.2.0',
    url: payload,
    sha256: createHash('sha256').update(body).digest('hex'),
    size: Buffer.byteLength(body),
  };
  const downloaded = await updater.downloadUpdate(manifest, join(dir, 'out'));
  assert.equal(require('node:fs').readFileSync(downloaded, 'utf8'), body);
  assert.match(downloaded, /ChangZheng-ADM-0\.2\.0\.exe$/);
});

test('下载更新：sha256 不匹配时报错并删除半成品', async () => {
  const dir = mkdtempSync(join(root, 'bad-'));
  const payload = join(dir, 'payload.exe');
  writeFileSync(payload, 'tampered', 'utf8');
  const manifest = {
    version: '0.2.0',
    url: payload,
    sha256: 'b'.repeat(64),
  };
  await assert.rejects(() => updater.downloadUpdate(manifest, join(dir, 'out')), /sha256/);
  const { readdirSync } = require('node:fs');
  const files = readdirSync(join(dir, 'out'));
  assert.deepEqual(files, []);
});
