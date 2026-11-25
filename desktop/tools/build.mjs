/**
 * 打一个可运行的 Windows 桌面目录（免安装、复制即用）。
 *
 *   node desktop/tools/build.mjs
 *
 * 产物：dist/ChangZheng ADM/
 *   ChangZheng ADM.exe         Electron 运行时（干净发行版，非 DSH 那份）
 *   resources/app.asar         桌面壳（main / preload / 启动页 / 设置页 / 错误页 / 主题）
 *   resources/harness/         harness 源码（由子进程 Node 直接跑 .ts）
 *   resources/assets/          图标、标题、背景
 *   runtime/node.exe           Node ≥24，用来跑 harness
 *
 * 全程不装 npm 依赖：Electron 直接取官方 zip，asar 用 desktop/tools/asar.mjs 打。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { ensureElectron } from './fetch-electron.mjs';
import { packAsar } from './asar.mjs';
import { buildInstaller } from './build-installer.mjs';

const here = import.meta.dirname;
const repoRoot = resolve(here, '..', '..');
const desktopDir = resolve(here, '..');
const APP_NAME = 'ChangZheng ADM';
const outDir = resolve(repoRoot, process.env.ADM_OUT || join('dist', APP_NAME));

function log(message) {
  process.stdout.write(`${message}\n`);
}

function mustExist(file, what) {
  if (!existsSync(file)) throw new Error(`缺少${what}：${file}`);
  return file;
}

function findPython() {
  const candidates = [
    process.env.PYTHON,
    'C:\\Users\\Administrator\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
    'python',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-c', 'import PIL'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // 换下一个
    }
  }
  return null;
}

function makeIcon(png, ico) {
  const python = findPython();
  if (!python) {
    log('[icon] 没找到带 Pillow 的 Python，跳过 .ico（窗口仍会用 png 图标）');
    return false;
  }
  execFileSync(python, [join(here, 'make-ico.py'), png, ico], { stdio: 'inherit' });
  return true;
}

function makeLogo(titlePng, logoPng) {
  const python = findPython();
  if (!python) {
    log('[logo] 没找到带 Pillow 的 Python，跳过 logo（标题栏会退回 icon）');
    return false;
  }
  execFileSync(python, [join(here, 'make-logo.py'), titlePng, logoPng], { stdio: 'inherit' });
  return true;
}

function makeWordmark(titlePng, wordmarkPng) {
  const python = findPython();
  if (!python) {
    log('[wordmark] 没找到带 Pillow 的 Python，跳过字标');
    return false;
  }
  execFileSync(python, [join(here, 'make-wordmark.py'), titlePng, wordmarkPng], { stdio: 'inherit' });
  return true;
}

function makeShortcut(targetExe, iconFile) {
  const lnk = join(outDir, `${APP_NAME}.lnk`);
  const quote = (value) => String(value).replace(/'/g, "''");
  const script = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut('${quote(lnk)}')`,
    `$sc.TargetPath = '${quote(targetExe)}'`,
    `$sc.WorkingDirectory = '${quote(outDir)}'`,
    `$sc.IconLocation = '${quote(iconFile)}'`,
    `$sc.Description = '${quote(APP_NAME)}'`,
    '$sc.Save()',
  ].join('; ');
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'ignore' });
    log(`[快捷方式] ${lnk}`);
  } catch {
    log('[快捷方式] 创建失败（不影响运行），可直接双击 exe');
  }
}

function writeUpdateManifest(installer, version) {
  const hash = createHash('sha256').update(readFileSync(installer)).digest('hex');
  const base = (process.env.UPDATE_BASE_URL || '').replace(/\/$/, '');
  const manifest = {
    version,
    notes: process.env.UPDATE_NOTES || `${APP_NAME} ${version}`,
    url: base ? `${base}/${encodeURIComponent(basename(installer))}` : '',
    sha256: hash,
    size: statSync(installer).size,
  };
  const file = join(outDir, '..', 'latest.json');
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  log(`[update] ${file}${manifest.url ? '' : '（url 为空：设置 UPDATE_BASE_URL 后重新构建）'}`);
  return manifest;
}
function findCsc() {
  const candidates = [
    process.env.CSC,
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 csc.exe（需要 .NET Framework 4.x）');
}

async function main() {
  if (!outDir.startsWith(`${repoRoot}${sep}`)) {
    throw new Error(`输出目录必须在仓库内：${outDir}`);
  }

  const appVersion = JSON.parse(readFileSync(join(desktopDir, 'app', 'package.json'), 'utf8')).version;
  const skipInstaller = process.argv.includes('--no-installer');
  log(`[1/6] 准备 Electron`);
  const electronDir = await ensureElectron();

  log(`[2/6] 清空输出目录 ${outDir}`);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  log('[3/6] 复制 Electron 运行时');
  for (const name of readdirSync(electronDir)) {
    if (name === 'resources') continue; // 我们自己的资源目录
    const source = join(electronDir, name);
    const target = join(outDir, name === 'electron.exe' ? `${APP_NAME} App.exe` : name);
    cpSync(source, target, { recursive: true });
  }

  log('[4/6] 复制 Node 与 harness');
  const nodeExe = join(outDir, 'runtime', 'node.exe');
  mkdirSync(join(outDir, 'runtime'), { recursive: true });
  copyFileSync(process.execPath, nodeExe);

  const harnessOut = join(outDir, 'resources', 'harness');
  mkdirSync(harnessOut, { recursive: true });
  cpSync(mustExist(join(repoRoot, 'src'), 'harness 源码'), join(harnessOut, 'src'), { recursive: true });
  copyFileSync(join(repoRoot, 'plugins.json'), join(harnessOut, 'plugins.json'));
  copyFileSync(join(repoRoot, 'agent-backends.example.json'), join(harnessOut, 'agent-backends.example.json'));
  copyFileSync(join(repoRoot, 'mcp.example.json'), join(harnessOut, 'mcp.example.json'));
  copyFileSync(join(repoRoot, 'package.json'), join(harnessOut, 'package.json'));
  copyFileSync(join(repoRoot, 'providers.example.json'), join(harnessOut, 'providers.example.json'));
  copyFileSync(join(repoRoot, 'pricing.example.json'), join(harnessOut, 'pricing.example.json'));
  // 运行时原生/前端依赖；必须随 harness 一起打包
  for (const dependency of ['node-pty', 'node-addon-api', '@xterm/xterm', '@xterm/addon-fit']) {
    const source = join(repoRoot, 'node_modules', dependency);
    if (existsSync(source)) {
      cpSync(source, join(harnessOut, 'node_modules', dependency), { recursive: true });
    }
  }

  log('[5/6] 准备品牌资源与桌面壳');
  const toolsOut = join(outDir, 'resources', 'tools');
  mkdirSync(toolsOut, { recursive: true });
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  if (existsSync(csc)) {
    execFileSync(csc, [
      '/nologo', '/target:exe', `/out:${join(toolsOut, 'embed-helper.exe')}`,
      '/r:System.Drawing.dll', join(repoRoot, 'desktop', 'tools', 'embed-helper.cs'),
    ], { windowsHide: true });
  } else {
    log('警告：找不到 csc.exe，跳过 embed-helper（外部应用嵌入不可用）');
  }

  const assetsOut = join(outDir, 'resources', 'assets');
  mkdirSync(assetsOut, { recursive: true });
  const iconPng = mustExist(join(repoRoot, 'resource', 'icon', 'icon_512.png'), '图标');
  const titlePng = mustExist(join(repoRoot, 'resource', '标题.png'), '标题图');
  const backgroundPng = mustExist(join(repoRoot, 'resource', 'background.png'), '背景图');
  copyFileSync(iconPng, join(assetsOut, 'icon.png'));
  copyFileSync(titlePng, join(assetsOut, 'title.png'));
  copyFileSync(backgroundPng, join(assetsOut, 'background.png'));

  const generatedIco = join(desktopDir, 'assets', 'icon.ico');
  mkdirSync(join(desktopDir, 'assets'), { recursive: true });
  if (!existsSync(generatedIco)) makeIcon(iconPng, generatedIco);
  if (existsSync(generatedIco)) copyFileSync(generatedIco, join(assetsOut, 'icon.ico'));

  // 标题图里那块方形头像 = 标题栏左上角 logo
  const generatedLogo = join(desktopDir, 'assets', 'logo.png');
  if (!existsSync(generatedLogo)) makeLogo(titlePng, generatedLogo);
  if (existsSync(generatedLogo)) copyFileSync(generatedLogo, join(assetsOut, 'logo.png'));

  // 标题图的完整字标（侧栏顶部品牌，DSH 的 deepseek HARNESS 位置）
  const generatedWordmark = join(desktopDir, 'assets', 'wordmark.png');
  if (!existsSync(generatedWordmark)) makeWordmark(titlePng, generatedWordmark);
  if (existsSync(generatedWordmark)) copyFileSync(generatedWordmark, join(assetsOut, 'wordmark.png'));

  // 真正的 Electron 是 "... App.exe"；用户双击的是启动器 "... .exe"
  const appExe = join(outDir, `${APP_NAME} App.exe`);
  const exe = join(outDir, `${APP_NAME}.exe`);
  if (existsSync(join(assetsOut, 'icon.ico'))) {
    try {
      const { patchExe } = await import('./patch-exe.mjs');
      const patched = await patchExe({
        exePath: appExe,
        icoPath: join(assetsOut, 'icon.ico'),
        version: appVersion,
        productName: APP_NAME,
        company: 'ChangZheng',
      });
      log(
        patched.patched
          ? `[exe] 图标/版本已写入（rcedit，${patched.version}）`
          : `[exe] 跳过：${patched.reason}`,
      );
      // DSH 这类宿主会全局设置 ELECTRON_RUN_AS_NODE=1；不关掉 RunAsNode，
      // 双击会被 Electron 当成 Node 跑（require('electron') 崩）。fuse 是二进制层的，
      // 关掉后环境变量不再生效，用户也不用改快捷方式。
      try {
        const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses');
        await flipFuses(appExe, {
          version: FuseVersion.V1,
          [FuseV1Options.RunAsNode]: false,
        });
        log('[exe] RunAsNode fuse 已关闭（无视 ELECTRON_RUN_AS_NODE）');
      } catch (err) {
        log(`[exe] fuse 处理失败（继续）：${err.message}`);
      }
    } catch (err) {
      log(`[exe] 打标失败（继续）：${err.message}`);
    }
  }

  // 启动器：清理 ELECTRON_RUN_AS_NODE；正常启动失败时自动用 --no-sandbox 重试
  const iconFile = join(assetsOut, 'icon.ico');
  const versionCs = join(desktopDir, '.stage', 'launcher-version.cs');
  mkdirSync(join(desktopDir, '.stage'), { recursive: true });
  writeFileSync(
    versionCs,
    [
      'using System.Reflection;',
      `[assembly: AssemblyTitle("${APP_NAME}")]`,
      `[assembly: AssemblyProduct("${APP_NAME}")]`,
      '[assembly: AssemblyCompany("ChangZheng")]',
      '[assembly: AssemblyDescription("ChangZheng ADM Launcher")]',
      `[assembly: AssemblyFileVersion("${appVersion}.0")]`,
      `[assembly: AssemblyVersion("${appVersion}.0")]`,
    ].join('\n'),
    'utf8',
  );
  execFileSync(
    findCsc(),
    [
      '/nologo',
      '/target:winexe',
      '/codepage:65001',
      '/optimize+',
      `/win32icon:${iconFile}`,
      `/out:${exe}`,
      '/r:System.Windows.Forms.dll',
      join(desktopDir, 'installer', 'Launcher.cs'),
      versionCs,
    ],
    { stdio: 'inherit' },
  );
  if (existsSync(iconFile)) {
    const { patchExe } = await import('./patch-exe.mjs');
    await patchExe({ exePath: exe, icoPath: iconFile, version: appVersion, productName: APP_NAME });
  }
  log('[exe] 启动器已生成');

  const stage = join(desktopDir, '.stage');
  rmSync(stage, { recursive: true, force: true });
  const appStage = join(stage, 'app');
  mkdirSync(appStage, { recursive: true });
  for (const name of readdirSync(join(desktopDir, 'app'))) {
    const source = join(desktopDir, 'app', name);
    if (!statSync(source).isFile()) continue;
    copyFileSync(source, join(appStage, name));
  }
  packAsar(appStage, join(outDir, 'resources', 'app.asar'));

  log('[6/6] 收尾');
  const info = {
    app: APP_NAME,
    version: appVersion,
    builtAt: new Date().toISOString(),
    electron: process.env.ELECTRON_VERSION || '44.7.0',
    node: process.version,
    output: outDir,
  };
  writeFileSync(join(outDir, 'BUILD-INFO.json'), `${JSON.stringify(info, null, 2)}\n`, 'utf8');

  if (existsSync(join(assetsOut, 'icon.ico'))) makeShortcut(exe, join(assetsOut, 'icon.ico'));

  // 安装包 + 更新清单（可用 --no-installer 跳过）
  let installer = null;
  if (!skipInstaller) {
    try {
      installer = await buildInstaller({
        appDir: outDir,
        iconPath: join(assetsOut, 'icon.ico'),
        version: appVersion,
        stageRoot: join(desktopDir, '.stage', 'installer'),
        outputFile: join(outDir, '..', `${APP_NAME} Setup ${appVersion}.exe`),
      });
      if (installer) writeUpdateManifest(installer.output, appVersion);
    } catch (err) {
      log(`[installer] 构建失败（继续）：${err.message}`);
    }
  }

  let bytes = 0;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      const stat = statSync(file);
      if (stat.isDirectory()) walk(file);
      else bytes += stat.size;
    }
  };
  walk(outDir);

  log('');
  log(`完成：${exe}`);
  log(`大小：${(bytes / 1048576).toFixed(0)} MB`);
  if (installer) log(`安装包：${installer.output}（${(installer.size / 1048576).toFixed(1)} MB）`);
  log(`启动：双击 exe，或运行 "${exe}"`);
  log('首次启动会在 %USERPROFILE%\\ChangZhengADM 初始化工作区与 agents.json');
}

main().catch((err) => {
  console.error(`构建失败：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
