'use strict';

/**
 * ChangZheng ADM 桌面壳（Windows 优先）。
 *
 * 它只做四件事：
 *   1. 起一个 harness 服务（Node 24 子进程跑 src/cli/main.ts --serve），等它打印 Web UI 地址；
 *   2. 用 Electron 窗口加载这个地址，注入红色主题；
 *   3. 提供设置（工作区 / API Key / 模型 / 沙箱），改完重启服务；
 *   4. 服务挂了给出可操作错误页，而不是白窗口。
 *
 * 为什么不把服务跑在 Electron 主进程里：harness 是 TypeScript + Node 24 的运行时特性
 * （原生类型擦除），Electron 自带的 Node 版本不可控；子进程还让"重启服务"变得干净。
 */

const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, shell, protocol, net, screen } = require('electron');
const updater = require('./updater.js');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const APP_NAME = 'ChangZheng ADM';
const APP_ID = 'com.changzheng.adm';
const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
const START_TIMEOUT_MS = 45_000;

let mainWindow = null;
let tray = null;
let trayHintShown = false;
let splashWindow = null;
let settingsWindow = null;
let serverProcess = null;
let serverUrl = null;
let serverError = '';
let quitting = false;
let boundsTimer = null;

/* ------------------------------- 路径与配置 ------------------------------- */

const resourcesRoot = process.resourcesPath;

/*
 * 必须在 ready 之前把 userData 目录建好。
 * 实测（Electron 44.7.0 / Windows 11 LTSC）：让 Chromium 自己去创建这个目录时，
 * 浏览器进程会在 ready 之前 0xC0000005 崩溃，表现为"双击没反应"。
 * 预建目录后一切正常 —— 目录不存在时才触发，所以干净的机器上必现。
 */
try {
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
} catch {
  // 目录建不出来时继续跑：真跑不起来会走错误页，至少能给出原因
}

function userDataDir() {
  return app.getPath('userData');
}

function configPath() {
  return path.join(userDataDir(), 'config.json');
}

function logPath() {
  return path.join(userDataDir(), 'logs', 'server.log');
}

/** harness 目录：打包后在 resources/harness；开发时就是仓库根 */
function harnessRoot() {
  const packaged = path.join(resourcesRoot, 'harness');
  if (fs.existsSync(path.join(packaged, 'src', 'cli', 'main.ts'))) return packaged;
  return path.resolve(__dirname, '..', '..');
}

function assetsRoot() {
  const packaged = path.join(resourcesRoot, 'assets');
  return fs.existsSync(packaged) ? packaged : path.join(__dirname, 'assets');
}

/** 资源文件：打包后的 assets/ 优先，开发时直接读仓库里的 resource/ */
function assetPath(name) {
  const packed = path.join(assetsRoot(), name);
  if (fs.existsSync(packed)) return packed;
  const repo = path.resolve(__dirname, '..', '..');
  const map = {
    'icon.png': [repo, 'resource', 'icon', 'icon_512.png'],
    'title.png': [repo, 'resource', '标题.png'],
    'background.png': [repo, 'resource', 'background.png'],
    'icon.ico': [repo, 'desktop', 'assets', 'icon.ico'],
    'logo.png': [repo, 'desktop', 'assets', 'logo.png'],
    'wordmark.png': [repo, 'desktop', 'assets', 'wordmark.png'],
  };
  const candidate = map[name];
  if (candidate) {
    const file = path.join(...candidate);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

function defaultWorkspaceDir() {
  return path.join(userDataDir(), 'workspaces', 'default');
}

function defaultConfig() {
  return {
    workspace: defaultWorkspaceDir(),
    appMode: 'standard',
    apiKey: process.env.HARNESS_API_KEY || '',
    baseUrl: process.env.HARNESS_BASE_URL || DEFAULT_BASE_URL,
    model: process.env.HARNESS_MODEL || '',
    sandbox: 'workspace-write',
    port: 0,
    nodePath: '',
    updateFeed: '',
    lastUpdateCheck: '',
    window: null,
  };
}

function loadConfig() {
  const defaults = defaultConfig();
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return defaults;
    return { ...defaults, ...raw, window: raw.window ?? null };
  } catch {
    return defaults;
  }
}

function saveConfig(next) {
  const merged = { ...defaultConfig(), ...(next || {}) };
  fs.mkdirSync(path.dirname(configPath()), { recursive: true });
  fs.writeFileSync(configPath(), `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  return merged;
}

/**
 * 首次升级到 AppData 数据目录：
 * - 只迁移「旧默认工作区」，用户自定义工作区不覆盖；
 * - 复制完成后把旧目录改名为 .bak-*，失败则保留旧目录；
 * - marker 防止重复迁移。
 */
function migrateDefaultWorkspace() {
  const marker = path.join(userDataDir(), '.workspace-migrated-v1');
  if (fs.existsSync(marker)) return;
  const cfg = loadConfig();
  const legacy = path.join(app.getPath('home'), 'ChangZhengADM');
  const target = defaultWorkspaceDir();
  try {
    const usingLegacy = path.resolve(cfg.workspace || '') === path.resolve(legacy);
    if (usingLegacy && fs.existsSync(legacy) && !fs.existsSync(target)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(legacy, target, { recursive: true, force: false, errorOnExist: false });
      try {
        fs.renameSync(legacy, `${legacy}.bak-${Date.now()}`);
      } catch {
        // 备份改名失败就保留旧目录，不影响新目录
      }
      saveConfig({ ...cfg, workspace: target });
      writeLog(`[workspace] 已迁移到 ${target}，旧目录保留备份\n`);
    } else if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }
    fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
  } catch (error) {
    writeLog(`[workspace] 迁移失败：${error instanceof Error ? error.message : String(error)}\n`);
  }
}

/* ------------------------------- 应用模式 ------------------------------- */

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function applyAppMode(mode, workspace, force = false) {
  const normalized = mode === 'mini' || mode === 'personal' ? mode : 'standard';
  const pluginRoot = path.join(harnessRoot(), 'plugins.json');
  const builtin = readJsonFile(pluginRoot, null);
  if (!builtin || !Array.isArray(builtin.plugins)) return false;
  const workspaceConfig = path.join(workspace, '.harness', 'plugins.json');
  const markerFile = path.join(workspace, '.harness', 'app-mode.json');
  const marker = readJsonFile(markerFile, null);
  if (!force && marker && marker.mode === normalized) return false;

  let entries;
  if (normalized === 'personal') {
    const personal = readJsonFile(path.join(workspace, '.harness', 'plugins.personal.json'), null);
    if (!personal || !Array.isArray(personal.plugins)) {
      // 没保存过个人插件集：不覆盖当前配置，只记录模式
      fs.mkdirSync(path.dirname(markerFile), { recursive: true });
      fs.writeFileSync(markerFile, `${JSON.stringify({ mode: normalized }, null, 2)}\n`, 'utf8');
      return false;
    }
    entries = personal.plugins;
  } else {
    const optional = builtin.plugins.filter((plugin) => plugin.required !== true);
    const optionalIds = new Set(optional.map((plugin) => plugin.id));
    const current = readJsonFile(workspaceConfig, { plugins: [] });
    const custom = Array.isArray(current.plugins)
      ? current.plugins.filter((plugin) => plugin && typeof plugin.id === 'string' && !optionalIds.has(plugin.id))
      : [];
    entries = [
      ...custom.map((plugin) => ({ ...plugin, enabled: normalized === 'standard' ? plugin.enabled : false })),
      ...optional.map((plugin) => ({ id: plugin.id, enabled: normalized === 'standard' })),
    ];
  }
  fs.mkdirSync(path.dirname(workspaceConfig), { recursive: true });
  fs.writeFileSync(workspaceConfig, `${JSON.stringify({ version: 1, plugins: entries }, null, 2)}\n`, 'utf8');
  fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  fs.writeFileSync(markerFile, `${JSON.stringify({ mode: normalized }, null, 2)}\n`, 'utf8');
  return true;
}

function savePersonalPluginSet(workspace) {
  const current = path.join(workspace, '.harness', 'plugins.json');
  const target = path.join(workspace, '.harness', 'plugins.personal.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(current)) fs.copyFileSync(current, target);
  else fs.writeFileSync(target, `${JSON.stringify({ version: 1, plugins: [] }, null, 2)}\n`, 'utf8');
  return target;
}

function writeLog(text) {
  try {
    fs.mkdirSync(path.dirname(logPath()), { recursive: true });
    const stat = fs.existsSync(logPath()) ? fs.statSync(logPath()) : null;
    if (stat && stat.size > 5 * 1024 * 1024) {
      fs.renameSync(logPath(), `${logPath()}.1`);
    }
    fs.appendFileSync(logPath(), text.endsWith('\n') ? text : `${text}\n`, 'utf8');
  } catch {
    // 日志写不进去不能影响主流程
  }
}

/** 工作区：agent 的 cwd，也是 .harness 的落点 */
function ensureWorkspace(cfg) {
  const workspace = path.resolve(cfg.workspace || defaultConfig().workspace);
  fs.mkdirSync(workspace, { recursive: true });

  const welcome = path.join(workspace, 'README.md');
  if (!fs.existsSync(welcome)) {
    fs.writeFileSync(
      welcome,
      [
        '# ChangZheng ADM 工作区',
        '',
        '这个目录是 agent 的工作根目录：它的读写边界、`.harness/` 会话与运行账本都落在这里。',
        '',
        '- 想让它改别的项目：在「设置」里把工作区改成那个项目的根目录（或把项目放进这里）。',
        '- `.harness/agents.json` 是每个模式的模型 / 工具 / 读写边界 / 沙箱，在「Agent」页可以改。',
        '- 结构说明见项目仓库的 docs/architecture.md。',
        '',
      ].join('\n'),
      'utf8',
    );
  }
  return workspace;
}

/* ------------------------------- Node 运行时 ------------------------------- */

function resolveNodePath(cfg) {
  const candidates = [
    cfg.nodePath,
    path.join(path.dirname(resourcesRoot), 'runtime', 'node.exe'),
    process.env.HARNESS_NODE,
    'C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (candidate === 'node') return candidate;
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // 忽略探测失败
    }
  }
  throw new Error(
    '找不到 Node 运行时（需要 Node ≥ 24）。\n' +
      '请安装 Node，或在设置里填写 node.exe 的完整路径。',
  );
}

/* ------------------------------- 服务进程 ------------------------------- */

function updateSplash(title, detail, mode) {
  if (!splashWindow || splashWindow.isDestroyed()) return;
  splashWindow.webContents.send('splash-status', { title, detail, mode });
}

function startServer() {
  return new Promise((resolve, reject) => {
    if (serverProcess) {
      reject(new Error('服务已经在运行'));
      return;
    }
    const cfg = loadConfig();
    let workspace;
    try {
      workspace = ensureWorkspace(cfg);
    } catch (err) {
      reject(err);
      return;
    }

    const node = resolveNodePath(cfg);
    const entry = path.join(harnessRoot(), 'src', 'cli', 'main.ts');
    if (!fs.existsSync(entry)) {
      reject(new Error(`找不到 harness 入口：${entry}`));
      return;
    }

    const args = [
      '--serve',
      '--port',
      String(Number(cfg.port) || 0),
      '--workspace',
      workspace,
    ];
    if (cfg.sandbox) args.push('--sandbox', String(cfg.sandbox));
    try {
      applyAppMode(cfg.appMode, workspace);
    } catch (error) {
      writeLog(`[app-mode] ${error instanceof Error ? error.message : String(error)}\n`);
    }

    const mock = !String(cfg.apiKey || '').trim();
    if (mock) args.push('--mock');

    const env = { ...process.env, HARNESS_BASE_URL: String(cfg.baseUrl || DEFAULT_BASE_URL).trim() };
    env.HARNESS_DATA_DIR = userDataDir();
    // 父进程可能被别的工具设置过（DSH 就会），不清掉会让 Electron/Node 行为异常
    delete env.ELECTRON_RUN_AS_NODE;
    if (mock) delete env.HARNESS_API_KEY;
    else env.HARNESS_API_KEY = String(cfg.apiKey).trim();
    if (cfg.model) env.HARNESS_MODEL = String(cfg.model).trim();

    writeLog(
      `\n===== ${new Date().toISOString()} 启动 ${APP_NAME} =====\n` +
        `命令：${node} ${entry} ${args.join(' ')}\n工作区：${workspace}\nagent：.harness/agents.json\n模式：${mock ? '离线 mock' : '在线'}\n`,
    );

    let child;
    try {
      child = spawn(node, [entry, ...args], {
        cwd: workspace,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }
    serverProcess = child;
    serverError = '';

    let settled = false;
    let buffer = '';
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      serverError = `服务在 ${START_TIMEOUT_MS / 1000} 秒内没有就绪。`;
      finish(reject, new Error(serverError));
      void stopServer();
    }, START_TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      writeLog(chunk);
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line) continue;
        const match = /Web UI:\s+(http:\/\/\S+)/.exec(line);
        if (match) {
          finish(resolve, { url: match[1], workspace, mock });
          return;
        }
        updateSplash('正在唤醒 agent…', line.slice(0, 160), mock ? '离线 mock' : '在线');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      writeLog(`[stderr] ${chunk}`);
      serverError = `${serverError}${chunk}`.slice(-8000);
    });

    child.on('error', (err) => {
      serverError = err.message;
      finish(reject, err);
    });

    child.on('exit', (code, signal) => {
      serverProcess = null;
      if (!settled) {
        const detail = serverError.trim() || `harness 进程退出（code=${code}, signal=${signal || 'none'}）`;
        finish(reject, new Error(detail));
        return;
      }
      if (!quitting) handleServerCrash(code, signal);
    });
  });
}

function stopServer() {
  const child = serverProcess;
  serverProcess = null;
  serverUrl = null;
  if (!child || child.killed || child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    try {
      // node 可能spawn 了工具子进程，Windows 上必须按进程树杀
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {});
    } catch {
      try {
        child.kill();
      } catch {
        // 已经退出
      }
    }
    setTimeout(finish, 3000);
  });
}

function handleServerCrash(code, signal) {
  const reason = serverError.trim() || `harness 进程意外退出（code=${code}, signal=${signal || 'none'}）`;
  writeLog(`[crash] ${reason}`);
  showError(`agent 服务已退出。\n\n${reason}`);
}

/* ------------------------------- 主题 ------------------------------- */

async function applyTheme(win) {
  try {
    const css = fs.readFileSync(path.join(__dirname, 'theme.css'), 'utf8');
    /*
     * 不用 webContents.insertCSS：实测（Electron 44）插进去的 :root 会被页面自己的 ui.css 盖掉，
     * 主题等于没上。直接往文档尾部追加一个 <style>，同源、后插入，同权重下由它赢。
     * 页面是单页应用（pushState），只要不整页跳转，注入一次就一直在。
     */
    const result = await win.webContents.executeJavaScript(`(() => {
      const id = 'adm-theme';
      const old = document.getElementById(id);
      if (old) old.remove();
      const style = document.createElement('style');
      style.id = id;
      style.textContent = ${JSON.stringify(css)};
      document.documentElement.appendChild(style);
      return getComputedStyle(document.documentElement).getPropertyValue('--mh-accent').trim();
    })()`);
    writeLog(`[theme] 注入完成，--mh-accent=${result || '(空)'}`);
  } catch (err) {
    writeLog(`[theme] 注入失败：${err.message}`);
  }
}

/* ------------------------------- 窗口 ------------------------------- */

function iconPath() {
  return assetPath('icon.ico') || assetPath('icon.png') || undefined;
}

function splashHtml() {
  return path.join(__dirname, 'splash.html');
}

function createSplash() {
  splashWindow = new BrowserWindow({
    width: 1000,
    height: 620,
    frame: false,
    resizable: false,
    movable: true,
    show: false,
    backgroundColor: '#2a0b0d',
    title: APP_NAME,
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  splashWindow.loadFile(splashHtml());
  splashWindow.once('ready-to-show', () => {
    if (splashWindow && !splashWindow.isDestroyed()) splashWindow.show();
  });
  splashWindow.on('closed', () => {
    splashWindow = null;
  });
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
  splashWindow = null;
}

function restoreBounds(cfg) {
  const saved = cfg.window;
  if (!saved) return { width: 1440, height: 900 };
  const width = Math.max(1024, Number(saved.width) || 1440);
  const height = Math.max(680, Number(saved.height) || 900);
  if (Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    const visible = screen.getAllDisplays().some((display) => {
      const b = display.bounds;
      return saved.x < b.x + b.width - 80 && saved.x + width > b.x + 80 && saved.y < b.y + b.height - 80 && saved.y + height > b.y + 40;
    });
    if (visible) return { x: saved.x, y: saved.y, width, height };
  }
  return { width, height };
}

function persistBounds(win) {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    const cfg = loadConfig();
    const bounds = win.isMaximized() ? cfg.window : { ...win.getNormalBounds(), maximized: false };
    saveConfig({ ...cfg, window: { ...bounds, maximized: win.isMaximized() } });
  }, 400);
}

async function createMain(url) {
  const cfg = loadConfig();
  const bounds = restoreBounds(cfg);
  mainWindow = new BrowserWindow({
    ...bounds,
    minWidth: 1024,
    minHeight: 680,
    title: APP_NAME,
    icon: iconPath(),
    backgroundColor: '#1b0e11',
    show: false,
    // 自绘标题条 + 自绘窗口按钮（DSH 的 Windows 布局：caption 行里放菜单/标题/控制）
    frame: false,
    roundedCorners: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  if (cfg.window?.maximized) mainWindow.maximize();

  mainWindow.on('resize', () => persistBounds(mainWindow));
  mainWindow.on('move', () => persistBounds(mainWindow));
  mainWindow.on('close', (event) => {
    persistBounds(mainWindow);
    // 有托盘时，关闭窗口只是收进托盘；真正退出走托盘/菜单的退出
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow.hide();
      writeLog('[tray] 窗口已收进托盘');
      if (!trayHintShown) {
        trayHintShown = true;
        try {
          tray.displayBalloon({ title: APP_NAME, content: '已收进托盘，双击图标恢复' });
        } catch {
          // 某些系统策略禁止气泡提示
        }
      }
    }
  });
  mainWindow.on('maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window:maximized', true);
  });
  mainWindow.on('unmaximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('window:maximized', false);
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  lockNavigation(mainWindow);
  // 页面自己的 <title> 是 mini-harness；窗口标题要固定成产品名，否则任务栏上认不出来
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    mainWindow.setTitle(APP_NAME);
  });
  await mainWindow.loadURL(url);
  await applyTheme(mainWindow);
  mainWindow.setTitle(APP_NAME);
  mainWindow.show();
  closeSplash();
  updateSplash('就绪', url, '');
  if (!tray) createTray();
  return mainWindow;
}

function lockNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url);
      const current = new URL(win.webContents.getURL());
      if (target.origin !== current.origin) {
        event.preventDefault();
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
      }
    } catch {
      event.preventDefault();
    }
  });
}

/* ------------------------- 托盘 / 自动更新 ------------------------- */

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (serverUrl) void createMain(serverUrl);
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function newConversationFromTray() {
  showMainWindow();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  void navigateMain('/').then(() => {
    mainWindow.webContents
      .executeJavaScript("document.querySelector('.side-brand')?.click();")
      .catch(() => {});
  });
}

function createTray() {
  const icon = assetPath('icon.ico') || assetPath('icon.png');
  if (!icon) {
    writeLog('[tray] 没有图标，跳过托盘');
    return;
  }
  try {
    tray = new Tray(icon);
    tray.setToolTip(`${APP_NAME} ${app.getVersion()}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: `打开 ${APP_NAME}`, click: showMainWindow },
        { label: '新建会话', click: newConversationFromTray },
        { label: '设置', click: () => { showMainWindow(); void navigateMain('/settings'); } },
        { type: 'separator' },
        { label: '重启 agent 服务', click: () => void restartAll() },
        { label: '检查更新…', click: () => void checkForUpdates(true) },
        { type: 'separator' },
        { label: '退出', click: () => { quitting = true; app.quit(); } },
      ]),
    );
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    writeLog('[tray] 已创建');
  } catch (err) {
    writeLog(`[tray] 创建失败：${err.message}`);
    tray = null;
  }
}

let updateCheckRunning = false;

async function checkForUpdates(manual = false) {
  if (updateCheckRunning) return { status: 'busy' };
  const cfg = loadConfig();
  const feed = String(cfg.updateFeed || '').trim();
  if (!feed) {
    if (manual) {
      await dialog.showMessageBox(mainWindow ?? undefined, {
        type: 'info',
        title: '检查更新',
        message: '还没有配置更新源',
        detail: '在 设置 → 更新 里填写 latest.json 的地址（https:// 或本地路径）。',
        buttons: ['好'],
      });
    }
    return { status: 'disabled' };
  }

  updateCheckRunning = true;
  try {
    const manifest = await updater.fetchManifest(feed);
    saveConfig({ ...cfg, lastUpdateCheck: new Date().toISOString() });
    if (!updater.isNewer(manifest.version, app.getVersion())) {
      if (manual) {
        await dialog.showMessageBox(mainWindow ?? undefined, {
          type: 'info',
          title: '检查更新',
          message: '已经是最新版本',
          detail: `${APP_NAME} ${app.getVersion()}`,
          buttons: ['好'],
        });
      }
      return { status: 'current', version: manifest.version };
    }

    const choice = await dialog.showMessageBox(mainWindow ?? undefined, {
      type: 'info',
      title: '发现新版本',
      message: `${APP_NAME} ${manifest.version}`,
      detail: `${manifest.notes || ''}\n\n当前版本：${app.getVersion()}`,
      buttons: ['下载并安装', '稍后'],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response !== 0) return { status: 'declined', version: manifest.version };

    const installer = await updater.downloadUpdate(
      manifest,
      path.join(app.getPath('temp'), 'ChangZhengADM-updates'),
    );
    const install = await dialog.showMessageBox(mainWindow ?? undefined, {
      type: 'info',
      title: '下载完成',
      message: '安装包已下载并通过校验',
      detail: `版本 ${manifest.version} 将覆盖安装并重启应用。`,
      buttons: ['立即安装并重启', '稍后'],
      defaultId: 0,
      cancelId: 1,
    });
    if (install.response !== 0) return { status: 'downloaded', installer };

    const child = spawn(installer, ['/S', '/R'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    setTimeout(() => {
      quitting = true;
      app.quit();
    }, 500);
    return { status: 'installing', version: manifest.version };
  } catch (err) {
    writeLog(`[update] ${err.message}`);
    if (manual) {
      await dialog.showMessageBox(mainWindow ?? undefined, {
        type: 'error',
        title: '检查更新失败',
        message: '检查更新失败',
        detail: String(err.message || err),
        buttons: ['好'],
      });
    }
    return { status: 'error', error: String(err.message || err) };
  } finally {
    updateCheckRunning = false;
  }
}
function showError(message) {
  closeSplash();
  const query = { message: String(message || '未知错误').slice(0, 4000), log: logPath() };
  if (mainWindow && !mainWindow.isDestroyed()) {
    void mainWindow.loadFile(path.join(__dirname, 'error.html'), { query });
    mainWindow.show();
    return;
  }
  mainWindow = new BrowserWindow({
    width: 980,
    height: 660,
    title: `${APP_NAME} · 启动失败`,
    icon: iconPath(),
    backgroundColor: '#1b0e11',
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  lockNavigation(mainWindow);
  void mainWindow.loadFile(path.join(__dirname, 'error.html'), { query });
}

function openSettings() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    width: 620,
    height: 720,
    resizable: true,
    minimizable: false,
    maximizable: false,
    parent: mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined,
    modal: false,
    frame: false,
    title: `设置 · ${APP_NAME}`,
    icon: iconPath(),
    backgroundColor: '#1b0e11',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  settingsWindow.loadFile(path.join(__dirname, 'settings.html'));
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
}

/* ------------------------------- 重启 / 退出 ------------------------------- */

/** 让主窗口切到某个 Web UI 视图（应用内设置页等），不整页刷新 */
async function navigateMain(pathname) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    await mainWindow.webContents.executeJavaScript(
      `history.pushState({}, '', ${JSON.stringify(pathname)}); window.dispatchEvent(new PopStateEvent('popstate'));`,
    );
  } catch (err) {
    writeLog(`[navigate] ${err.message}`);
  }
}

async function restartAll(startPath = '') {
  await stopServer();
  try {
    const info = await startServer();
    serverUrl = info.url;
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(startPath ? `${info.url.replace(/\/$/, '')}${startPath}` : info.url);
      await applyTheme(mainWindow);
      mainWindow.show();
    } else {
      await createMain(info.url);
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.close();
  } catch (err) {
    showError(err.message);
  }
}

/* ------------------------------- 菜单 ------------------------------- */

function buildMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        {
          label: '打开工作区',
          click: () => {
            const cfg = loadConfig();
            shell.openPath(ensureWorkspace(cfg));
          },
        },
        {
          label: '打开 .harness（Agent 配置）',
          click: () => {
            const cfg = loadConfig();
            const dir = path.join(ensureWorkspace(cfg), '.harness');
            fs.mkdirSync(dir, { recursive: true });
            shell.openPath(dir);
          },
        },
        { type: 'separator' },
        { label: '设置…', accelerator: 'CmdOrCtrl+,', click: () => void navigateMain('/settings') },
        { label: '重启 agent 服务', click: () => void restartAll() },
        { type: 'separator' },
        { role: 'quit', label: '退出' },
      ],
    },
    { role: 'editMenu', label: '编辑' },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'forceReload', label: '强制重新加载' },
        { type: 'separator' },
        { role: 'resetZoom', label: '实际大小' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
        { role: 'toggleDevTools', label: '开发者工具' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '打开服务日志', click: () => shell.openPath(logPath()) },
        { label: '检查更新…', click: () => void checkForUpdates(true) },
        { type: 'separator' },
        {
          label: '关于',
          click: () => {
            void dialog.showMessageBox(mainWindow ?? undefined, {
              type: 'info',
              title: `关于 ${APP_NAME}`,
              message: APP_NAME,
              detail: [
                `版本 ${app.getVersion()}`,
                `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
                `工作区：${ensureWorkspace(loadConfig())}`,
                `日志：${logPath()}`,
              ].join('\n'),
              buttons: ['好'],
              icon: assetPath('icon.png') || undefined,
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------------- IPC ------------------------------- */

function registerIpc() {
  ipcMain.handle('config:get', () => loadConfig());
  ipcMain.handle('app:check-updates', () => checkForUpdates(true));
  ipcMain.handle('update:state', () => ({
    version: app.getVersion(),
    feed: String(loadConfig().updateFeed || ''),
    lastCheck: String(loadConfig().lastUpdateCheck || ''),
  }));
  ipcMain.handle('config:save', async (_event, next) => {
    const saved = saveConfig(next);
    // 先返回，再重启：否则渲染进程会在 invoke 还没回来时被关掉
    setTimeout(() => {
      void restartAll();
    }, 200);
    return saved;
  });
  ipcMain.handle('workspace:switch', async (_event, target) => {
    const next = path.resolve(String(target || ''));
    if (!next) throw new Error('工作区路径为空');
    fs.mkdirSync(next, { recursive: true });
    const cfg = loadConfig();
    const saved = saveConfig({ ...cfg, workspace: next });
    setTimeout(() => {
      // 应用窗口不退出，只重启 harness；切换后直接落到终端页
      void restartAll('/terminal');
    }, 200);
    return saved;
  });
  ipcMain.handle('app-mode:set', async (_event, mode) => {
    const normalized = mode === 'mini' || mode === 'personal' ? mode : 'standard';
    const cfg = saveConfig({ ...loadConfig(), appMode: normalized });
    const workspace = ensureWorkspace(cfg);
    applyAppMode(normalized, workspace, true);
    setTimeout(() => {
      void restartAll('/');
    }, 200);
    return { appMode: normalized };
  });
  ipcMain.handle('app-mode:save-personal', async () => {
    const cfg = loadConfig();
    return savePersonalPluginSet(ensureWorkspace(cfg));
  });
  ipcMain.handle('dialog:directory', async () => {    const result = await dialog.showOpenDialog(settingsWindow ?? mainWindow ?? undefined, {
      title: '选择工作区目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('dialog:file', async (_event, filters) => {
    const result = await dialog.showOpenDialog(settingsWindow ?? mainWindow ?? undefined, {
      title: '选择文件',
      properties: ['openFile'],
      filters: Array.isArray(filters) ? filters : undefined,
    });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('app:open-log', () => shell.openPath(logPath()));
  ipcMain.handle('app:open-workspace', () => shell.openPath(ensureWorkspace(loadConfig())));
  ipcMain.handle('app:quit', () => app.quit());
  ipcMain.handle('app:edit', (_event, action) => {
    const allowed = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'];
    const win = BrowserWindow.getFocusedWindow();
    if (!win || !allowed.includes(String(action))) return false;
    win.webContents[String(action)]();
    return true;
  });
  ipcMain.handle('window:control', (_event, action) => {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    if (!win || win.isDestroyed()) return { maximized: false };
    const act = String(action);
    if (act === 'minimize') win.minimize();
    else if (act === 'maximize') {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    } else if (act === 'close') win.close();
    return { maximized: win.isMaximized() };
  });
  ipcMain.handle('window:state', () => ({ maximized: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()) }));
  ipcMain.handle('app:about', async () => {
    await dialog.showMessageBox(BrowserWindow.getFocusedWindow() ?? mainWindow ?? undefined, {
      type: 'info',
      title: `关于 ${APP_NAME}`,
      message: APP_NAME,
      detail: [
        `版本 ${app.getVersion()}`,
        `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
        `工作区：${ensureWorkspace(loadConfig())}`,
        `日志：${logPath()}`,
      ].join('\n'),
      buttons: ['好'],
      icon: assetPath('logo.png') || assetPath('icon.png') || undefined,
    });
    return true;
  });
  ipcMain.handle('server:restart', async () => {
    await restartAll();
    return true;
  });
  ipcMain.handle('server:error-info', () => ({ message: serverError, log: logPath() }));
  ipcMain.handle('app:versions', () => ({
    app: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    harness: harnessRoot(),
    workspace: ensureWorkspace(loadConfig()),
    mock: !String(loadConfig().apiKey || '').trim(),
  }));
  ipcMain.handle('settings:open', () => {
    openSettings();
    return true;
  });
}

/* ------------------------------- 启动 ------------------------------- */

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'adm-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

const allowMultiple = process.env.ADM_ALLOW_MULTI === '1';
let hasLock = false;
if (!allowMultiple) {
  try {
    hasLock = app.requestSingleInstanceLock();
  } catch {
    hasLock = false;
  }
}

if (!allowMultiple && !hasLock) {
  app.quit();
} else {
  if (!allowMultiple) {
    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  }

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID);
    migrateDefaultWorkspace();
    protocol.handle('adm-asset', (request) => {
      try {
        const url = new URL(request.url);
        const name = path.basename(decodeURIComponent(url.pathname || '')) || path.basename(url.host);
        const target = assetPath(name);
        if (!target) return new Response('not found', { status: 404 });
        return net.fetch(pathToFileURL(target).toString());
      } catch {
        return new Response('bad request', { status: 400 });
      }
    });

    registerIpc();
    buildMenu();
    createSplash();

    try {
      const info = await startServer();
      serverUrl = info.url;
      updateSplash('正在载入界面…', info.url, info.mock ? '离线 mock' : '在线');
      await createMain(info.url);
      if (String(loadConfig().updateFeed || '').trim()) {
        setTimeout(() => {
          void checkForUpdates(false);
        }, 8000);
      }
    } catch (err) {
      showError(err && err.message ? err.message : String(err));
    }
  });
}

app.on('before-quit', () => {
  quitting = true;
  void stopServer();
});

app.on('window-all-closed', () => {
  // 有托盘时，关窗口只是收进托盘；退出走托盘/菜单
  if (tray) return;
  if (process.platform !== 'darwin') app.quit();
});
