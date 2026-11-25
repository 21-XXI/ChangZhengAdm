import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const util = require('../desktop/app/external-apps-util.js') as {
  nativeHandleToHex(buffer: Buffer): string;
  codexCandidates(env?: Record<string, string>): string[];
  pickWindow(windows: Array<{ title: string; width: number; height: number }>, pattern?: string): unknown;
};

test('桌面外部应用：句柄转换/Codex 探测路径/窗口选择', () => {
  assert.equal(util.nativeHandleToHex(Buffer.from([0x78, 0x56, 0x34, 0x12, 0, 0, 0, 0])), '0x12345678');
  const candidates = util.codexCandidates({
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    ProgramFiles: 'C:\\PF',
    'ProgramFiles(x86)': 'C:\\PF86',
  });
  assert.ok(candidates[0].includes('codex\\Codex.exe'));
  assert.ok(candidates.some((item) => item.startsWith('C:\\PF\\Codex')));

  const windows = [
    { title: 'Small', width: 100, height: 100 },
    { title: 'Codex Desktop', width: 300, height: 200 },
    { title: 'Big', width: 900, height: 700 },
  ];
  assert.equal((util.pickWindow(windows, 'codex') as { title: string }).title, 'Codex Desktop');
  assert.equal((util.pickWindow(windows) as { title: string }).title, 'Big');
  assert.equal(util.pickWindow([], 'x'), null);
});
