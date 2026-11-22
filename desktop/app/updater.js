'use strict';

/**
 * 自动更新：读清单 → 比较版本 → 下载安装包 → 校验 sha256。
 *
 * 清单（latest.json）：
 *   {
 *     "version": "0.1.1",
 *     "notes": "改了什么",
 *     "url": "https://example.com/ChangZheng-ADM-Setup-0.1.1.exe",
 *     "sha256": "64 位十六进制",
 *     "size": 123456789
 *   }
 *
 * 开发/离线时 url 也可以写本地路径或 file:// —— 便于在没有服务器的情况下测完整流程。
 * 安装交给自解压 Setup.exe（/S 静默、/R 安装后重启）。
 */

const { createHash } = require('node:crypto');
const { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { fileURLToPath } = require('node:url');

function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(value || '').trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] || '',
  };
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (a.pre === b.pre) return 0;
  if (!a.pre) return 1; // 正式版 > 预发布
  if (!b.pre) return -1;
  return a.pre > b.pre ? 1 : -1;
}

function isNewer(remote, current) {
  return compareVersions(remote, current) > 0;
}

function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('更新清单必须是 JSON 对象');
  const version = String(raw.version || '').trim();
  if (!parseVersion(version)) throw new Error(`更新清单的 version 不合法：${version || '(空)'}`);
  const url = String(raw.url || '').trim();
  if (!url) throw new Error('更新清单缺少 url（安装包地址或本地路径）');
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('更新清单的 sha256 必须是 64 位十六进制');
  let size = null;
  if (raw.size !== undefined && raw.size !== null) {
    size = Number(raw.size);
    if (!Number.isFinite(size) || size <= 0) throw new Error('更新清单的 size 不合法');
  }
  return {
    version,
    url,
    sha256,
    size,
    notes: String(raw.notes || '').slice(0, 4000),
  };
}

function isRemote(source) {
  return /^https?:\/\//i.test(source);
}

function localPath(source) {
  return source.startsWith('file://') ? fileURLToPath(source) : resolve(source);
}

async function readText(source, timeoutMs) {
  if (isRemote(source)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(source, { signal: controller.signal, redirect: 'follow' });
      if (!response.ok) throw new Error(`更新清单请求失败：HTTP ${response.status}`);
      return await response.text();
    } finally {
      clearTimeout(timer);
    }
  }
  return readFileSync(localPath(source), 'utf8');
}

async function fetchManifest(feed, options = {}) {
  const timeoutMs = options.timeoutMs || 15000;
  const text = await readText(feed, timeoutMs);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(`更新清单不是合法 JSON：${err.message}`);
  }
  return validateManifest(raw);
}

async function downloadUpdate(manifest, destDir, options = {}) {
  const timeoutMs = options.timeoutMs || 180000;
  mkdirSync(destDir, { recursive: true });
  const target = join(destDir, `ChangZheng-ADM-${manifest.version}.exe`);
  rmSync(target, { force: true });

  const hash = createHash('sha256');
  if (isRemote(manifest.url)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(manifest.url, { signal: controller.signal, redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
      const hasher = new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), hasher, createWriteStream(target));
    } finally {
      clearTimeout(timer);
    }
  } else {
    const source = localPath(manifest.url);
    if (!existsSync(source)) throw new Error(`找不到安装包：${source}`);
    copyFileSync(source, target);
    hash.update(readFileSync(target));
  }

  const digest = hash.digest('hex');
  if (digest !== manifest.sha256) {
    rmSync(target, { force: true });
    throw new Error('安装包校验失败：sha256 不匹配');
  }
  if (manifest.size !== null && statSync(target).size !== manifest.size) {
    rmSync(target, { force: true });
    throw new Error('安装包校验失败：文件大小不匹配');
  }
  return target;
}

module.exports = {
  parseVersion,
  compareVersions,
  isNewer,
  validateManifest,
  fetchManifest,
  downloadUpdate,
};
