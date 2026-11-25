'use strict';

/**
 * 外部桌面应用接入（Windows）：启动/发现窗口 → SetParent 嵌入主窗口 → 移动/截图/深色/关闭。
 *
 * 原生操作由一个 C# helper 完成（desktop/tools/embed-helper.cs）；
 * Electron 主进程只做生命周期、坐标换算和 IPC。
 */

const { app, BrowserWindow, ipcMain, screen } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { nativeHandleToHex, codexCandidates, pickWindow } = require('./external-apps-util.js');

const COMPILER = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const states = new Map();

function helperPath() {
  const packaged = path.join(process.resourcesPath, 'tools', 'embed-helper.exe');
  if (fs.existsSync(packaged)) return packaged;
  const dev = path.resolve(__dirname, '..', '.cache', 'embed-helper.exe');
  if (fs.existsSync(dev)) return dev;
  return compileHelper(dev);
}

function compileHelper(target) {
  const source = path.resolve(__dirname, '..', 'tools', 'embed-helper.cs');
  if (!fs.existsSync(COMPILER)) throw new Error(`找不到 C# 编译器：${COMPILER}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const result = require('node:child_process').spawnSync(COMPILER, [
    '/nologo', '/target:exe', `/out:${target}`, '/r:System.Drawing.dll', source,
  ], { encoding: 'utf8', windowsHide: true });
  if (result.status !== 0 || !fs.existsSync(target)) {
    throw new Error(`embed-helper 编译失败：${result.stderr || result.stdout}`);
  }
  return target;
}

function runHelper(args, timeout = 20_000) {
  return new Promise((resolve, reject) => {
    execFile(helperPath(), args, { timeout, windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`embed-helper ${args[0]} 失败：${stderr || error.message}`));
        return;
      }
      const line = String(stdout).trim().split(/\r?\n/).pop();
      try {
        const parsed = JSON.parse(line);
        if (!parsed.ok) reject(new Error(parsed.error || 'helper 返回失败'));
        else resolve(parsed);
      } catch (parseError) {
        reject(new Error(`embed-helper 输出不是 JSON：${line || parseError.message}`));
      }
    });
  });
}

/** Electron 的原生句柄是小端 Buffer；转成 helper 接受的十六进制字符串 */

function configuredApps(config) {
  const apps = Array.isArray(config.externalApps) ? config.externalApps : [];
  return apps
    .filter((item) => item && typeof item.id === 'string' && typeof item.command === 'string')
    .map((item) => ({
      id: item.id,
      title: item.title || item.id,
      command: item.command,
      args: Array.isArray(item.args) ? item.args.map(String) : [],
      windowTitle: typeof item.windowTitle === 'string' ? item.windowTitle : '',
      dark: item.dark !== false,
    }));
}

function discoverApps(config) {
  const configured = configuredApps(config);
  const found = [];
  if (!configured.some((item) => item.id === 'codex')) {
    const codex = codexCandidates().find((candidate) => fs.existsSync(candidate));
    if (codex) {
      found.push({
        id: 'codex',
        title: 'Codex 桌面端',
        command: codex,
        args: [],
        windowTitle: 'Codex',
        dark: true,
        detected: true,
      });
    }
  }
  for (const item of configured) found.push({ ...item, detected: fs.existsSync(item.command) });
  return found;
}

function appDefinition(id, config) {
  return discoverApps(config).find((item) => item.id === id) || null;
}

function mainWindowOf(getMainWindow) {
  const window = getMainWindow();
  if (!window || window.isDestroyed()) throw new Error('主窗口不可用');
  return window;
}

function scaleFor(window) {
  const display = screen.getDisplayMatching(window.getBounds());
  return display && display.scaleFactor ? display.scaleFactor : 1;
}

function physicalBounds(window, bounds) {
  const scale = scaleFor(window);
  return {
    x: Math.max(0, Math.round((bounds.x || 0) * scale)),
    y: Math.max(0, Math.round((bounds.y || 0) * scale)),
    width: Math.max(80, Math.round((bounds.width || 800) * scale)),
    height: Math.max(60, Math.round((bounds.height || 500) * scale)),
  };
}

async function waitForWindow(pid, titlePattern, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const result = await runHelper(['find', '--pid', String(pid)]);
    const windows = Array.isArray(result.windows) ? result.windows : [];
    if (windows.length > 0) {
      return pickWindow(windows, titlePattern);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return null;
}

function emitStatus(getMainWindow, payload) {
  const window = getMainWindow();
  if (window && !window.isDestroyed()) window.webContents.send('external-app:status', payload);
}

function register(options) {
  const getMainWindow = options.getMainWindow;
  const getConfig = options.getConfig;

  ipcMain.handle('external-app:list', () => {
    const config = getConfig();
    return {
      apps: discoverApps(config),
      running: [...states.values()].map((state) => ({ id: state.id, title: state.title, hwnd: state.hwnd })),
    };
  });

  ipcMain.handle('external-app:start', async (_event, request) => {
    const id = String(request?.id || '');
    const config = getConfig();
    const definition = appDefinition(id, config);
    if (!definition) throw new Error(`未发现外部应用：${id}`);
    if (states.has(id)) return { ok: true, state: states.get(id) };

    const window = mainWindowOf(getMainWindow);
    let pid = 0;
    let child = null;
    try {
      child = spawn(definition.command, definition.args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
      pid = child.pid || 0;
      child.unref();
    } catch (error) {
      throw new Error(`启动失败：${error.message}`);
    }

    let found = await waitForWindow(pid, definition.windowTitle);
    if (!found && definition.windowTitle) {
      // 应用可能是单实例：新进程退出，已有窗口属于旧 pid；按标题再找一次
      const existing = await runHelper(['find', '--pid', '0']);
      const windows = Array.isArray(existing.windows) ? existing.windows : [];
      found = pickWindow(windows, definition.windowTitle);
      if (found) pid = Number(found.pid) || pid;
    }
    if (!found) throw new Error('应用已启动，但没有等到可嵌入的窗口');
    const parent = nativeHandleToHex(window.getNativeWindowHandle());
    await runHelper(['attach', '--hwnd', found.hwnd, '--parent', parent]);
    const bounds = physicalBounds(window, request.bounds || { x: 0, y: 0, width: 800, height: 520 });
    await runHelper(['move', '--hwnd', found.hwnd, '--x', String(bounds.x), '--y', String(bounds.y), '--w', String(bounds.width), '--h', String(bounds.height)]);
    if (definition.dark !== false) {
      await runHelper(['dark', '--hwnd', found.hwnd, '--enable', '1']).catch(() => {});
    }
    const state = {
      id,
      title: definition.title,
      command: definition.command,
      pid,
      hwnd: found.hwnd,
      startedAt: new Date().toISOString(),
    };
    states.set(id, state);
    emitStatus(getMainWindow, { type: 'started', state });
    return { ok: true, state };
  });

  ipcMain.handle('external-app:move', async (_event, request) => {
    const state = states.get(String(request?.id || ''));
    if (!state) throw new Error('外部应用未启动');
    const window = mainWindowOf(getMainWindow);
    const bounds = physicalBounds(window, request.bounds || {});
    await runHelper(['move', '--hwnd', state.hwnd, '--x', String(bounds.x), '--y', String(bounds.y), '--w', String(bounds.width), '--h', String(bounds.height)]);
    return { ok: true };
  });

  ipcMain.handle('external-app:screenshot', async (_event, request) => {
    const state = states.get(String(request?.id || ''));
    if (!state) throw new Error('外部应用未启动');
    const dir = path.join(app.getPath('userData'), 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${state.id}-${Date.now()}.png`);
    await runHelper(['screenshot', '--hwnd', state.hwnd, '--out', target], 30_000);
    const data = fs.readFileSync(target).toString('base64');
    return { ok: true, path: target, dataUrl: `data:image/png;base64,${data}` };
  });

  ipcMain.handle('external-app:stop', async (_event, request) => {
    const id = String(request?.id || '');
    const state = states.get(id);
    if (!state) return { ok: true };
    await runHelper(['detach', '--hwnd', state.hwnd]).catch(() => {});
    await runHelper(['close', '--hwnd', state.hwnd]).catch(() => {});
    states.delete(id);
    emitStatus(getMainWindow, { type: 'stopped', state });
    return { ok: true };
  });

  ipcMain.handle('external-app:detach', async (_event, request) => {
    const id = String(request?.id || '');
    const state = states.get(id);
    if (!state) return { ok: true };
    await runHelper(['detach', '--hwnd', state.hwnd]).catch(() => {});
    states.delete(id);
    emitStatus(getMainWindow, { type: 'detached', state });
    return { ok: true };
  });

  return {
    stopAll() {
      for (const state of states.values()) {
        try {
          // 退出时只 detach，避免误关用户还没保存的桌面应用
          require('node:child_process').execFileSync(helperPath(), ['detach', '--hwnd', state.hwnd], { windowsHide: true, timeout: 3000 });
        } catch {
          // 忽略
        }
      }
      states.clear();
    },
  };
}

module.exports = { register, discoverApps, nativeHandleToHex, codexCandidates };
