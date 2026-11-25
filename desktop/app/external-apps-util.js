'use strict';

/** 外部应用接入的纯函数，便于在 Node 测试里验证（不依赖 Electron）。 */

function nativeHandleToHex(buffer) {
  let value = 0n;
  for (let index = buffer.length - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(buffer[index]);
  }
  return `0x${value.toString(16)}`;
}

function codexCandidates(env = process.env) {
  const local = env.LOCALAPPDATA || '';
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  return [
    `${local}\\Programs\\codex\\Codex.exe`,
    `${local}\\Programs\\Codex\\Codex.exe`,
    `${local}\\Programs\\codex-desktop\\Codex.exe`,
    `${programFiles}\\Codex\\Codex.exe`,
    `${programFilesX86}\\Codex\\Codex.exe`,
  ];
}

/** 优先标题匹配；否则选面积最大的可见窗口 */
function pickWindow(windows, titlePattern) {
  const list = Array.isArray(windows) ? windows.slice() : [];
  if (list.length === 0) return null;
  if (titlePattern) {
    try {
      const pattern = new RegExp(titlePattern, 'i');
      const matched = list.find((item) => pattern.test(String(item.title || '')));
      if (matched) return matched;
    } catch {
      // 正则不合法时退回面积排序
    }
  }
  return list.sort((a, b) => (Number(b.width) * Number(b.height)) - (Number(a.width) * Number(a.height)))[0];
}

module.exports = { nativeHandleToHex, codexCandidates, pickWindow };
