/**
 * 生成 per-user MSI（WiX 7 CLI）。
 *
 * 用法：node desktop/tools/build-msi.mjs [distDir]
 * 需要 wix 在 PATH，或设置 WIX_EXE。
 *
 * 安装位置：%LOCALAPPDATA%\Programs\ChangZheng ADM
 * 数据目录：%APPDATA%\ChangZheng ADM（MSI 不碰）
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const distDir = resolve(process.argv[2] || join(repoRoot, 'dist', 'ChangZheng ADM'));
const rawVersion = JSON.parse(readFileSync(join(repoRoot, 'desktop', 'app', 'package.json'), 'utf8')).version;
const version = `${rawVersion}.0`;
const outFile = join(repoRoot, 'dist', `ChangZheng ADM Setup ${rawVersion}.msi`);
const stage = join(repoRoot, 'desktop', '.stage', 'msi');
mkdirSync(stage, { recursive: true });
const wxsFile = join(stage, 'ChangZhengADM.wxs');

const wix = process.env.WIX_EXE || 'C:\\Program Files\\WiX Toolset v7.0\\bin\\wix.exe';
if (!existsSync(wix)) {
  console.error(`找不到 WiX：${wix}`);
  process.exit(2);
}
if (!existsSync(join(distDir, 'ChangZheng ADM.exe'))) {
  console.error(`找不到发行目录：${distDir}`);
  process.exit(2);
}

const xmlEscape = (value) => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

const componentIds = [];
let sequence = 0;

function componentFor(full, rel) {
  const id = `cmp_${++sequence}`;
  componentIds.push(id);
  return `\n            <Component Id="${id}" Guid="*">
              <File Id="file_${id}" Source="${xmlEscape(full)}" KeyPath="yes" />
            </Component>`;
}

function directoryFor(dir, name, id) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  let inner = '';
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      inner += directoryFor(full, entry.name, `dir_${++sequence}`);
    } else if (entry.isFile()) {
      inner += componentFor(full, entry.name);
    }
  }
  return `\n          <Directory Id="${id}" Name="${xmlEscape(name)}">${inner}
          </Directory>`;
}

const installFolder = directoryFor(distDir, 'ChangZheng ADM', 'INSTALLFOLDER');
const shortcutXml = `
            <Component Id="cmp_shortcut" Guid="*">
              <Shortcut Id="StartMenuShortcut" Directory="AppProgramMenuFolder" Name="ChangZheng ADM"
                        Target="[INSTALLFOLDER]ChangZheng ADM.exe" WorkingDirectory="INSTALLFOLDER" />
              <Shortcut Id="DesktopShortcut" Directory="DesktopFolder" Name="ChangZheng ADM"
                        Target="[INSTALLFOLDER]ChangZheng ADM.exe" WorkingDirectory="INSTALLFOLDER" />
              <RegistryValue Root="HKCU" Key="Software\\ChangZheng\\ChangZhengADM" Name="installed" Type="integer" Value="1" KeyPath="yes" />
              <RemoveFolder Id="RemoveAppProgramMenuFolder" Directory="AppProgramMenuFolder" On="uninstall" />
            </Component>`;
const rootClose = installFolder.lastIndexOf('</Directory>');
const installFolderWithShortcut = `${installFolder.slice(0, rootClose)}${shortcutXml}\n          ${installFolder.slice(rootClose)}`;
const componentRefs = componentIds.map((id) => `      <ComponentRef Id="${id}" />`).join('\n');

const wxs = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="ChangZheng ADM" Manufacturer="ChangZheng" Version="${version}"
           UpgradeCode="6D4C4B1C-8B4A-4D0A-9C4B-8E2F7C5A1B31"
           InstallerVersion="500" Scope="perUser" Compressed="yes">
    <MajorUpgrade DowngradeErrorMessage="已经安装了更高版本的 ChangZheng ADM。" />
    <MediaTemplate EmbedCab="yes" CompressionLevel="high" />
    <Icon Id="AppIcon" SourceFile="${xmlEscape(join(repoRoot, 'desktop', 'assets', 'icon.ico'))}" />
    <Property Id="ARPPRODUCTICON" Value="AppIcon" />

    <StandardDirectory Id="LocalAppDataFolder">
      <Directory Id="ProgramsFolder" Name="Programs">
${installFolderWithShortcut}
      </Directory>
    </StandardDirectory>
    <StandardDirectory Id="ProgramMenuFolder">
      <Directory Id="AppProgramMenuFolder" Name="ChangZheng ADM" />
    </StandardDirectory>
    <StandardDirectory Id="DesktopFolder" />

    <Feature Id="MainFeature" Title="ChangZheng ADM" Level="1">
${componentRefs}
      <ComponentRef Id="cmp_shortcut" />
    </Feature>
  </Package>
</Wix>
`;

writeFileSync(wxsFile, wxs, 'utf8');
console.log(`[msi] wxs: ${wxsFile}`);
console.log(`[msi] files: ${componentIds.length}`);
try {
  execFileSync(wix, ['build', '-acceptEula', 'wix7', '-arch', 'x64', '-o', outFile, wxsFile], {
    cwd: repoRoot,
    stdio: 'inherit',
    windowsHide: true,
  });
  console.log(`[msi] 完成：${outFile}`);
} catch (error) {
  console.error(`[msi] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
