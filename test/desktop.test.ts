/**
 * 桌面端静态与打包测试（不启动 Electron）。
 *
 * 这条测试的由来：桌面壳的失败大多是"装配"级别的 ——
 * 页面里的 id 与 preload 暴露的 API 对不上、asar 打包器写错一个 offset、
 * 主进程忘了在 ready 前建 userData（表现为双击没反应）。这些都不需要真的开窗口就能测。
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error 桌面构建脚本是纯 .mjs，没有类型声明
import { packAsar } from '../desktop/tools/asar.mjs';

const root = process.cwd();
const desktop = join(root, 'desktop');
const appDir = join(desktop, 'app');
mkdirSync(join(root, '.harness'), { recursive: true });

const read = (file: string) => readFileSync(join(appDir, file), 'utf8');

/** 读 asar：验证打包器真的写出了 Electron 能读的结构，而不只是"没抛错" */
function readAsar(file: string) {
  const buffer = readFileSync(file);
  assert.equal(buffer.readUInt32LE(0), 4, 'asar 头部第一个字段应为 4');
  const headerSize = buffer.readUInt32LE(4);
  const headerBuffer = buffer.subarray(8, 8 + headerSize);
  const jsonLength = headerBuffer.readUInt32LE(4);
  const header = JSON.parse(headerBuffer.subarray(8, 8 + jsonLength).toString('utf8')) as {
    files: Record<string, { size: number; offset: string; files?: Record<string, unknown> }>;
  };
  const payloadStart = 8 + headerSize;
  const entry = (path: string) => {
    const parts = path.split('/');
    let node: any = header;
    for (const part of parts) node = node.files[part];
    return { meta: node, bytes: buffer.subarray(payloadStart + Number(node.offset), payloadStart + Number(node.offset) + node.size) };
  };
  return { header, entry };
}

test('桌面壳：package.json 的入口真实存在，主进程与 preload 能编译', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.main, 'main.js');
  assert.ok(existsSync(join(appDir, pkg.main)));
  assert.equal(pkg.productName, 'ChangZheng ADM');

  for (const file of ['main.js', 'preload.js']) {
    const source = read(file);
    // CJS：new Function 只编译不执行，能抓语法错误
    assert.doesNotThrow(() => new Function(source), `${file} 语法错误`);
  }
});

test('桌面壳：页面与 preload 的契约对得上（window.adm 的每个调用都有实现）', () => {
  const preload = read('preload.js');
  for (const api of ['getConfig', 'saveConfig', 'pickDirectory', 'pickFile', 'openLog', 'openWorkspace', 'restart', 'quit', 'openSettings']) {
    assert.ok(preload.includes(`${api}:`), `preload 缺 ${api}`);
  }

  const main = read('main.js');
  for (const channel of ['config:get', 'config:save', 'dialog:directory', 'dialog:file', 'app:open-log', 'app:open-workspace', 'server:restart', 'settings:open']) {
    assert.ok(main.includes(`'${channel}'`), `主进程没处理 IPC ${channel}`);
  }

  const settings = read('settings.html');
  for (const id of ['workspace', 'apiKey', 'baseUrl', 'model', 'sandbox', 'port']) {
    assert.ok(settings.includes(`id="${id}"`), `设置页缺字段 ${id}`);
  }

  const error = read('error.html');
  assert.ok(error.includes("params.get('message')"), '错误页要显示真实错误原文');
  assert.ok(error.includes('重试启动'));

  const splash = read('splash.html');
  assert.ok(splash.includes('adm-asset://local/title.png'), '启动页要用标题图');
  assert.ok(splash.includes('adm-asset://local/background.png'), '启动页要用背景图');
  assert.ok(splash.includes('onSplashStatus'), '启动页要接收状态更新');
});

test('桌面壳：ready 之前必须建好 userData（Electron 44 首次运行会崩）', () => {
  const main = read('main.js');
  const mkdirAt = main.indexOf('mkdirSync(app.getPath(\'userData\')');
  const readyAt = main.indexOf('app.whenReady()');
  assert.ok(mkdirAt > 0, 'main.js 应预建 userData 目录');
  assert.ok(readyAt > mkdirAt, '预建必须在 whenReady 之前');
});

test('桌面壳：主题注入用 <style>，并且不改 harness 的布局规则', () => {
  const main = read('main.js');
  assert.ok(main.includes("id = 'adm-theme'"), '主题应注入一个带 id 的 style');
  assert.ok(!main.includes('insertCSS(css'), '不要用 insertCSS：:root 会被页面的 ui.css 盖掉');

  const theme = read('theme.css');
  for (const token of ['--mh-accent', '--mh-bg', '--mh-surface', '--mh-line', '--mh-text']) {
    assert.ok(theme.includes(token), `主题缺 token ${token}`);
  }
  assert.match(theme, /--mh-accent:\s*#cf3b46/);
  assert.ok(main.includes("'adm-asset'"), '背景资源走自定义协议');
  assert.ok(!theme.includes('adm-asset://local/background.png'), '背景统一由页面设置，不在主题里叠第二张');
  // 主题层不该动布局：布局不变量由 ui.css 与 app.test.ts 管
  assert.ok(!theme.includes('grid-template-columns'), '主题不应覆盖布局');
});

test('桌面壳：服务是子进程 + 从 stdout 解析地址 + 端口自动分配', () => {
  const main = read('main.js');
  assert.ok(main.includes("'--serve'"), '要以 --serve 启动 harness');
  assert.ok(main.includes("'--port'"), '要显式传端口（0 = 自动）');
  assert.ok(main.includes('/Web UI:\\s+(http:\\/\\/\\S+)/'), '要解析服务打印的地址');
  assert.ok(main.includes('taskkill'), '退出时要按进程树杀子进程');
  assert.ok(main.includes("delete env.ELECTRON_RUN_AS_NODE"), '不能把父进程的 ELECTRON_RUN_AS_NODE 传下去');
});

test('asar 打包器：结构与内容都能被读回来（含嵌套目录）', () => {
  const dir = mkdtempSync(join(root, '.harness', 'test-desktop-'));
  const source = join(dir, 'source');
  mkdirSync(join(source, 'sub'), { recursive: true });
  writeFileSync(join(source, 'main.js'), 'console.log("hi")', 'utf8');
  writeFileSync(join(source, 'package.json'), '{"main":"main.js"}', 'utf8');
  writeFileSync(join(source, 'sub', 'a.txt'), '中文内容', 'utf8');

  const out = join(dir, 'app.asar');
  const result = packAsar(source, out);
  assert.equal(result.files, 3);

  const archive = readAsar(out);
  assert.equal(archive.entry('main.js').bytes.toString('utf8'), 'console.log("hi")');
  assert.equal(archive.entry('sub/a.txt').bytes.toString('utf8'), '中文内容');
  assert.equal(archive.entry('package.json').bytes.toString('utf8'), '{"main":"main.js"}');
  // 每个文件都要按 4 字节对齐
  const files = Object.values(archive.header.files).filter((meta: any) => 'offset' in meta);
  assert.equal(files.length, 2, '顶层应有两个文件');
  for (const meta of files) {
    assert.equal(Number((meta as any).offset) % 4, 0);
  }
});

test('构建脚本：语法可编译，且输出路径被限制在仓库内', () => {
  const node = process.execPath;
  for (const file of ['build.mjs', 'dev.mjs', 'fetch-electron.mjs', 'asar.mjs']) {
    // 受限沙箱里 Node 的管道会被拦（spawnSync 返回 status=null / EPERM），
    // 这时改用继承 stdio 再查一次：语法错误仍会打到 stderr，检查不会因此被跳过。
    let result: { status: number | null; stderr?: string | Buffer } = spawnSync(node, ['--check', join(desktop, 'tools', file)], { encoding: 'utf8' });
    if (result.status === null) {
      result = spawnSync(node, ['--check', join(desktop, 'tools', file)], { stdio: ['ignore', 'ignore', 'inherit'] });
    }
    assert.equal(result.status, 0, `${file} 语法错误：${result.stderr}`);
  }
  const build = readFileSync(join(desktop, 'tools', 'build.mjs'), 'utf8');
  assert.ok(build.includes('outDir.startsWith'), '构建前必须校验输出目录在仓库内');
  assert.ok(build.includes("cpSync(mustExist(join(repoRoot, 'src')"), '构建要把 harness 源码放进 resources/harness');
  assert.ok(build.includes("copyFileSync(process.execPath"), '构建要自带 Node 运行时');

  // fetch-electron 被 build.mjs import 时，process.argv[2] 是构建参数（如 --no-installer），
  // 不能当缓存目录：曾经把 Electron 解压到仓库根下的 --no-installer/。
  const fetchElectron = readFileSync(join(desktop, 'tools', 'fetch-electron.mjs'), 'utf8');
  assert.ok(fetchElectron.includes('isEntry'), 'fetch-electron 必须区分"直接运行"与"被 import"');
  assert.ok(fetchElectron.includes('defaultCacheDir'), '缓存目录要有不依赖 argv 的默认值');
  assert.match(fetchElectron, /isEntry \? process\.argv\[2\]/, '只有直接运行时才接受 argv[2] 作为缓存目录');
});

test('托盘与自动更新：托盘常驻、关窗收纳、更新清单与静默安装链路齐全', () => {
  const main = read('main.js');
  assert.match(main, /require\('electron'\)[\s\S]*Tray/);
  assert.match(main, /new Tray\(/);
  assert.match(main, /if \(!quitting && tray\)/, '关窗时应收进托盘');
  assert.match(main, /window-all-closed[\s\S]*if \(tray\) return/, '有托盘时不能直接退出');
  assert.match(main, /require\('\.\/updater\.js'\)/);
  assert.match(main, /checkForUpdates/);
  assert.match(main, /spawn\(installer, \['\/S', '\/R'\]/);

  const preload = read('preload.js');
  assert.match(preload, /checkUpdates/);
  assert.match(preload, /updateState/);

  const settings = read('settings.html');
  assert.match(settings, /id="updateFeed"/);
  assert.match(settings, /updateFeed: \$\('updateFeed'\)\.value\.trim\(\)/);

  const config = JSON.parse(read('package.json'));
  assert.equal(config.productName, 'ChangZheng ADM');
});

test('安装器：Setup/Uninstall 源码、ZIP 载荷构建脚本、图标与版本信息', () => {
  const setup = readFileSync(join(desktop, 'installer', 'Setup.cs'), 'utf8');
  const uninstall = readFileSync(join(desktop, 'installer', 'Uninstall.cs'), 'utf8');
  assert.match(setup, /ADMZIP01/, '安装器要能识别追加的 ZIP 载荷');
  assert.match(setup, /\/S/, '静默安装');
  assert.match(setup, /WriteUninstaller|UninstallRegKey|UninstallString/, '注册卸载入口');
  assert.match(setup, /CreateShortcut/, '创建桌面/开始菜单快捷方式');
  assert.match(uninstall, /QuietUninstallString|rmdir \/s \/q/, '卸载器要能删除自身目录');
  assert.match(uninstall, /Registry\.CurrentUser\.DeleteSubKeyTree/, '卸载清理注册表');

  const builder = readFileSync(join(desktop, 'tools', 'build-installer.mjs'), 'utf8');
  assert.match(builder, /csc\.exe/);
  assert.match(builder, /patchExe/);
  assert.match(builder, /ADMZIP01/);
  assert.match(builder, /payload\.zip/);

  const build = readFileSync(join(desktop, 'tools', 'build.mjs'), 'utf8');
  assert.match(build, /from '\.\/build-installer\.mjs'/);
  assert.match(build, /writeUpdateManifest/);
});

test('启动器与兼容修复：清 ELECTRON_RUN_AS_NODE、崩溃回退 --no-sandbox、rcedit + RunAsNode fuse', () => {
  const launcher = readFileSync(join(desktop, 'installer', 'Launcher.cs'), 'utf8');
  assert.match(launcher, /ELECTRON_RUN_AS_NODE/, '启动器要清掉宿主注入的 Node 模式');
  assert.match(launcher, /--no-sandbox/, '崩溃时回退无沙箱启动');
  assert.match(launcher, /0x80000003/, '识别 Chromium 的 STATUS_BREAKPOINT');

  const build = readFileSync(join(desktop, 'tools', 'build.mjs'), 'utf8');
  assert.match(build, /App\.exe/, '真正的 Electron 改名 App.exe');
  assert.match(build, /flipFuses/);
  assert.match(build, /RunAsNode/);

  const patch = readFileSync(join(desktop, 'tools', 'patch-exe.mjs'), 'utf8');
  assert.match(patch, /rcedit/);
  assert.match(patch, /set-icon/);
});
