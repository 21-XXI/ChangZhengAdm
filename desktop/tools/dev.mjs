/**
 * 开发模式：直接用缓存里的 Electron 跑 desktop/app（不打 asar、不复制 node）。
 *
 *   node desktop/tools/dev.mjs
 */

import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { ensureElectron } from './fetch-electron.mjs';

const electronDir = await ensureElectron();
const appDir = resolve(import.meta.dirname, '..', 'app');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(join(electronDir, 'electron.exe'), [appDir], {
  stdio: 'inherit',
  env,
  cwd: resolve(import.meta.dirname, '..', '..'),
});

child.on('exit', (code) => process.exit(code ?? 0));
