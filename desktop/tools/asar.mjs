/**
 * 零依赖 asar 打包器（只做本项目需要的事：把一个目录打成 Electron 能读的 app.asar）。
 *
 * 为什么自己写：DSH 的桌面包启用了 Electron 的 "only load app from asar" 保险丝，
 * `resources/app/` 目录会被忽略，必须给 `resources/app.asar`。而项目本身没有依赖，
 * 为了一个打包动作去装 @electron/asar 不划算。
 *
 * 格式（与 @electron/asar 一致，已用 DSH 的 app.asar 对过）：
 *   [u32: 4][u32: header 长度]            ← 8 字节
 *   [u32: header payload 长度][u32: JSON 字节数][JSON][补齐到 4]
 *   [文件内容…（每个文件 4 字节对齐，offset 相对 payload 起点）]
 */

import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function buildTree(dir, files, prefix) {
  const node = { files: {} };
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      node.files[entry.name] = buildTree(abs, files, `${prefix}${entry.name}/`);
    } else if (entry.isFile()) {
      const record = { size: statSync(abs).size, offset: '0' };
      node.files[entry.name] = record;
      files.push({ record, abs });
    }
  }
  return node;
}

export function packAsar(sourceDir, outFile) {
  const files = [];
  const tree = buildTree(sourceDir, files, '');

  const payload = [];
  let offset = 0;
  for (const file of files) {
    const data = readFileSync(file.abs);
    file.record.offset = String(offset);
    payload.push(data);
    offset += data.length;
    const pad = (4 - (offset % 4)) % 4;
    if (pad > 0) {
      payload.push(Buffer.alloc(pad));
      offset += pad;
    }
  }

  const json = Buffer.from(JSON.stringify(tree), 'utf8');
  const jsonPad = (4 - ((4 + json.length) % 4)) % 4;
  const header = Buffer.alloc(8 + json.length + jsonPad);
  header.writeUInt32LE(4 + json.length + jsonPad, 0); // payload 长度（含字符串长度字段）
  header.writeUInt32LE(json.length, 4);
  json.copy(header, 8);

  const head = Buffer.alloc(8);
  head.writeUInt32LE(4, 0); // 下一个 pickle 的 payload 长度
  head.writeUInt32LE(header.length, 4);

  mkdirSync(join(outFile, '..'), { recursive: true });
  writeFileSync(outFile, Buffer.concat([head, header, ...payload]));
  return { files: files.length, bytes: 8 + header.length + offset };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , source, out] = process.argv;
  if (!source || !out) {
    console.error('用法：node desktop/tools/asar.mjs <源目录> <app.asar>');
    process.exit(2);
  }
  const result = packAsar(source, out);
  console.log(`已打包 ${result.files} 个文件 → ${out}（${(result.bytes / 1024).toFixed(1)} KB）`);
}
