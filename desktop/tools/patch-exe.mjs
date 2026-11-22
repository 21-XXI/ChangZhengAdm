/**
 * 给 Electron 的 exe 打上品牌：图标组 + 版本信息。
 *
 * 用 electron 官方的 rcedit，而不是 resedit：
 * resedit 重写 PE 资源后，Electron 44 的 Chromium 在启动时会以
 * 0x80000003（STATUS_BREAKPOINT）退出；rcedit 只做资源更新，实测不影响启动。
 *
 * rcedit 首次构建会自动下载到 desktop/.cache/rcedit/（和 Electron 一样）。
 */

import { execFileSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const here = import.meta.dirname;
const cacheDir = join(here, '..', '.cache', 'rcedit');
const cacheExe = join(cacheDir, 'rcedit-x64.exe');

function findCached() {
  const candidates = [process.env.RCEDIT, cacheExe, join(here, 'bin', 'rcedit-x64.exe')].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).size > 100_000) return candidate;
  }
  return null;
}

async function ensureRcedit() {
  const cached = findCached();
  if (cached) return cached;

  mkdirSync(cacheDir, { recursive: true });
  const response = await fetch('https://api.github.com/repos/electron/rcedit/releases/latest', {
    headers: { 'User-Agent': 'changzheng-adm-build' },
  });
  if (!response.ok) throw new Error(`获取 rcedit 版本失败：HTTP ${response.status}`);
  const release = await response.json();
  const asset =
    release.assets.find((item) => /rcedit-x64\.exe$/i.test(item.name)) ||
    release.assets.find((item) => /rcedit.*\.exe$/i.test(item.name));
  if (!asset) throw new Error('rcedit release 里没有 exe');
  const download = await fetch(asset.browser_download_url, { redirect: 'follow' });
  if (!download.ok || !download.body) throw new Error(`下载 rcedit 失败：HTTP ${download.status}`);
  await pipeline(Readable.fromWeb(download.body), createWriteStream(cacheExe));
  return cacheExe;
}

export async function patchExe({ exePath, icoPath, version = '0.1.0', productName = 'ChangZheng ADM', company = 'ChangZheng' }) {
  let rcedit;
  try {
    rcedit = await ensureRcedit();
  } catch (err) {
    return { patched: false, reason: `rcedit 不可用：${err.message}` };
  }

  const fourPart = `${version}.0`;
  const args = [
    exePath,
    '--set-icon', icoPath,
    '--set-file-version', fourPart,
    '--set-product-version', fourPart,
    '--set-version-string', 'ProductName', productName,
    '--set-version-string', 'FileDescription', productName,
    '--set-version-string', 'CompanyName', company,
    '--set-version-string', 'FileVersion', String(version),
    '--set-version-string', 'ProductVersion', String(version),
    '--set-version-string', 'OriginalFilename', `${productName}.exe`,
    '--set-version-string', 'InternalName', productName,
    '--set-version-string', 'LegalCopyright', 'MIT',
  ];
  execFileSync(rcedit, args, { stdio: 'inherit' });
  return { patched: true, tool: 'rcedit', version: fourPart };
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const [, , exePath, icoPath, version] = process.argv;
  if (!exePath || !icoPath) {
    console.error('用法：node desktop/tools/patch-exe.mjs <exe> <ico> [version]');
    process.exit(2);
  }
  const result = await patchExe({ exePath, icoPath, version });
  console.log(result.patched ? `已写入图标与版本：${JSON.stringify(result)}` : `跳过：${result.reason}`);
}
