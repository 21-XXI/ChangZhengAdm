/**
 * 构建自解压安装器（不依赖 NSIS / Inno / SFX 模块）：
 *
 *   Setup.exe（C# WinForms，csc 编译）
 *   + payload.zip（整个 dist 应用 + Uninstall.exe）
 *   + 32 字节尾部（"ADMZIP01" + zip 偏移 + zip 长度）
 *
 * 运行 Setup.exe 时它读自己的尾部，把 ZIP 抽到临时目录再解压安装；
 * `/S` 或环境变量 ADM_UPDATE=1 走静默安装（自动更新用）。
 *
 * 为什么不用 NSIS：NSIS 3.11（32 位）在 300MB+ 的安装包上会
 * "error creating mmap"，在这个受限环境里无法产出；自解压方案没有这个限制。
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SEVEN_ZIP = [
  process.env.SEVEN_ZIP,
  'C:\\Program Files\\7-Zip\\7z.exe',
  'C:\\Program Files (x86)\\7-Zip\\7z.exe',
  '7z',
].filter(Boolean);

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

function findSevenZip() {
  for (const candidate of SEVEN_ZIP) {
    if (candidate === '7z') {
      try {
        execFileSync('7z', ['i'], { stdio: 'ignore' });
        return '7z';
      } catch {
        continue;
      }
    }
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 7z.exe（需要 7-Zip）');
}

function versionInfo({ title, description, version }) {
  const four = `${version}.0`;
  return [
    'using System.Reflection;',
    `[assembly: AssemblyTitle("${title}")]`,
    `[assembly: AssemblyProduct("${title}")]`,
    '[assembly: AssemblyCompany("ChangZheng")]',
    `[assembly: AssemblyDescription("${description}")]`,
    `[assembly: AssemblyFileVersion("${four}")]`,
    `[assembly: AssemblyVersion("${four}")]`,
  ].join('\n');
}

function compile({ csc, source, outFile, icon, title, description, version, stageDir }) {
  const infoFile = join(stageDir, `${title.replace(/\s+/g, '')}-version.cs`);
  writeFileSync(infoFile, versionInfo({ title, description, version }), 'utf8');
  execFileSync(
    csc,
    [
      '/nologo',
      '/target:winexe',
      '/codepage:65001',
      '/optimize+',
      '/platform:anycpu',
      `/win32icon:${icon}`,
      `/out:${outFile}`,
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      '/r:System.IO.Compression.FileSystem.dll',
      '/r:Microsoft.CSharp.dll',
      source,
      infoFile,
    ],
    { stdio: 'inherit' },
  );
}

export function buildInstaller({ appDir, iconPath, version, stageRoot, outputFile }) {
  const csc = findCsc();
  const sevenZip = findSevenZip();
  const stage = stageRoot;
  rmSync(stage, { recursive: true, force: true });
  const payloadDir = join(stage, 'payload');
  mkdirSync(payloadDir, { recursive: true });

  // 1) 编译 Setup.exe / Uninstall.exe
  const setupExe = join(stage, 'Setup.exe');
  const uninstallExe = join(payloadDir, 'Uninstall.exe');
  compile({
    csc,
    source: join(import.meta.dirname, '..', 'installer', 'Setup.cs'),
    outFile: setupExe,
    icon: iconPath,
    title: 'ChangZheng ADM',
    description: 'ChangZheng ADM Setup',
    version,
    stageDir: stage,
  });
  compile({
    csc,
    source: join(import.meta.dirname, '..', 'installer', 'Uninstall.cs'),
    outFile: uninstallExe,
    icon: iconPath,
    title: 'ChangZheng ADM Uninstall',
    description: 'ChangZheng ADM Uninstaller',
    version,
    stageDir: stage,
  });

  // 2) 载荷：应用文件 + 卸载器
  cpSync(appDir, payloadDir, { recursive: true });

  const zipPath = join(stage, 'payload.zip');
  execFileSync(sevenZip, ['a', '-tzip', '-mx=5', '-bso0', '-bsp0', zipPath, '.'], { cwd: payloadDir, stdio: 'inherit' });

  // 3) 给 Setup.exe 打图标/版本，再把 zip + 尾部追加到它后面
  const patched = join(stage, 'Setup-patched.exe');
  copyFileSync(setupExe, patched);
  return import('./patch-exe.mjs').then(({ patchExe }) => {
    return patchExe({ exePath: patched, icoPath: iconPath, version, productName: 'ChangZheng ADM', company: 'ChangZheng' }).then((result) => {
      const base = readFileSync(patched);
      const payload = readFileSync(zipPath);
      const trailer = Buffer.alloc(32);
      trailer.write('ADMZIP01', 0, 'ascii');
      trailer.writeBigInt64LE(BigInt(base.length), 8);
      trailer.writeBigInt64LE(BigInt(payload.length), 16);
      mkdirSync(join(outputFile, '..'), { recursive: true });
      writeFileSync(outputFile, Buffer.concat([base, payload, trailer]));
      return {
        output: outputFile,
        size: statSync(outputFile).size,
        iconPatched: result.patched === true,
        setupBytes: base.length,
        payloadBytes: payload.length,
      };
    });
  });
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  console.error('这个模块由 desktop/tools/build.mjs 调用，不单独运行。');
  process.exit(2);
}
