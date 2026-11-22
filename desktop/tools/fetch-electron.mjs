/**
 * 取一份干净的 Electron Windows x64 发行版（带缓存）。
 *
 * 为什么不用本机安装的 DSH 那份：它的 exe 开了 Electron 的
 * "only load app from asar" + "embedded asar integrity" 保险丝，
 * 换掉 resources/app.asar 之后进程会直接静默退出（无法加载任何外部 app）。
 *
 * 用法：
 *   node desktop/tools/fetch-electron.mjs [缓存目录]
 * 可用环境变量覆盖：
 *   ELECTRON_VERSION（默认 44.7.0）
 *   ELECTRON_MIRROR（默认 GitHub releases；国内可用 npmmirror 的 /mirrors/electron）
 */

import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const version = process.env.ELECTRON_VERSION || '44.7.0';
// 只有直接当脚本跑时才把 argv[2] 当缓存目录：build.mjs 带 --no-installer 之类的
// 参数 import 本模块时，argv[2] 是构建参数，不是目录（曾把 Electron 解压到 --no-installer/）。
const isEntry = Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(import.meta.filename);
const defaultCacheDir = join(import.meta.dirname, '..', '.cache');
const cacheDir = resolve(isEntry ? process.argv[2] || defaultCacheDir : defaultCacheDir);
const zipPath = join(cacheDir, `electron-v${version}-win32-x64.zip`);
const extractDir = join(cacheDir, `electron-v${version}-win32-x64`);
const mirror = (process.env.ELECTRON_MIRROR || 'https://github.com/electron/electron/releases/download').replace(/\/$/, '');
const url = `${mirror}/v${version}/electron-v${version}-win32-x64.zip`;

function log(message) {
  process.stdout.write(`${message}\n`);
}

export async function ensureElectron() {
  const exe = join(extractDir, 'electron.exe');
  if (existsSync(exe)) {
    log(`[electron] 复用已解压的 v${version}：${extractDir}`);
    return extractDir;
  }
  mkdirSync(cacheDir, { recursive: true });

  if (!existsSync(zipPath) || statSync(zipPath).size < 50_000_000) {
    log(`[electron] 下载 v${version}：${url}`);
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status}`);
    const total = Number(response.headers.get('content-length') || 0);
    let received = 0;
    let lastReport = 0;
    const body = Readable.fromWeb(response.body);
    body.on('data', (chunk) => {
      received += chunk.length;
      const now = Date.now();
      if (now - lastReport > 1000) {
        lastReport = now;
        const percent = total ? ((received / total) * 100).toFixed(1) : '?';
        process.stdout.write(`\r[electron] ${(received / 1048576).toFixed(1)} MB / ${(total / 1048576).toFixed(0)} MB (${percent}%)`);
      }
    });
    await pipeline(body, createWriteStream(zipPath));
    process.stdout.write('\n');
    if (statSync(zipPath).size < 50_000_000) throw new Error('下载的 zip 太小，可能不是完整包');
  } else {
    log(`[electron] 复用缓存 zip：${zipPath}`);
  }

  log(`[electron] 解压到 ${extractDir}`);
  mkdirSync(extractDir, { recursive: true });
  // Windows 自带的 bsdtar 直接支持 zip
  execFileSync('tar', ['-xf', zipPath, '-C', extractDir], { stdio: 'inherit' });
  if (!existsSync(exe)) throw new Error(`解压后找不到 electron.exe：${exe}`);
  return extractDir;
}

if (isEntry) {
  ensureElectron()
    .then((dir) => log(`[electron] 就绪：${join(dir, 'electron.exe')}`))
    .catch((err) => {
      console.error(`[electron] 失败：${err.message}`);
      process.exit(1);
    });
}
