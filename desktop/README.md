# ChangZheng ADM 桌面端（Windows）

把仓库里的 harness 装进一个 Electron 壳：双击启动 → 启动页 → 本地 agent 服务 → 完整 Web UI。
界面与 harness 共用（`src/web/`），桌面端负责**启动、品牌、标题条/菜单、设置、窗口生命周期**，
几何按 DSH 的 Windows 布局对齐。

![主界面](../../docs/images/desktop-chat.png)
![菜单](../../docs/images/desktop-menu.png)

## 目录

```
desktop/
  app/                 Electron 主进程与页面（会被打成 resources/app.asar）
    main.js            起服务、开窗口、菜单、设置 IPC、窗口控制、错误页
    external-apps.js   外部桌面应用嵌入：启动/查找窗口/SetParent/移动/截图/关闭
    preload.js         contextBridge：window.adm
    splash.html        启动页（标题图 + 背景图 + 状态）
    settings.html      设置窗口（仅启动失败页兜底；正常走应用内 /settings）
    error.html         启动失败页（错误原文 + 重试 / 设置 / 日志）
    theme.css          红色主题（覆盖 --mh-* token）与标题条/菜单材质
    updater.js         自动更新：版本比较、清单校验、下载与 sha256
  tools/
    fetch-electron.mjs 下载并解压干净 Electron（带缓存）
    asar.mjs           零依赖 asar 打包器
    build.mjs          组装 dist/ChangZheng ADM/ + 安装包 + latest.json
    embed-helper.cs    Win32 窗口嵌入/移动/截图/深色 helper（构建时用 csc 编译）
    external-apps-util.js 句柄转换/Codex 路径探测/窗口选择
    build-installer.mjs 编译 Setup/Uninstall，追加 ZIP 载荷，产出 Setup.exe
    patch-exe.mjs      rcedit 写 exe 图标组与版本信息
    dev.mjs            开发模式（直接跑 app/，不打包）
    make-ico.py        PNG → 多尺寸 .ico
    make-logo.py       标题图 → 方形头像 logo
    make-wordmark.py   标题图 → 侧栏字标
    make-hero.py       中文句子 → 像素艺术字 SVG（新对话主视觉）
  installer/
    Setup.cs           自解压安装器（WinForms；/S 静默，/R 装完启动）
    Uninstall.cs       卸载器（快捷方式/注册表/自身目录）
  assets/              构建产物：icon.ico / logo.png / wordmark.png（生成，已忽略）
  .cache/              Electron 发行版缓存（已忽略）
```

## 构建与运行

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node desktop\tools\build.mjs
& ".\dist\ChangZheng ADM\ChangZheng ADM.exe"
```

首次构建会下载 Electron（~150 MB，缓存在 `desktop/.cache/`；国内可设
`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron`）。构建依赖：

- `desktop` 下 `pnpm install`（装 `@electron/fuses`，构建时关闭 RunAsNode）；
- .NET Framework 的 `csc.exe`（编译安装器/卸载器/启动器）；Windows 自带；
- `rcedit`（electron 官方，首次构建自动下载到 `desktop/.cache/rcedit/`）；
- `@electron/fuses`（`pnpm install` 安装，构建时关闭 RunAsNode fuse）；
- 7-Zip（打 ZIP 载荷）；默认找 `C:\Program Files\7-Zip\7z.exe`。

产物约 460 MB，另外生成 `dist\ChangZheng ADM Setup <版本>.exe` 与 `dist\latest.json`：

| 路径 | 作用 |
|---|---|
| `ChangZheng ADM.exe` | 启动器（用户双击它；~230 KB） |
| `ChangZheng ADM App.exe` | Electron 运行时（由启动器拉起） |
| `resources/app.asar` | 桌面壳（本次构建生成） |
| `resources/harness/` | harness 源码（Node 直接跑 `.ts`，不需要构建） |
| `resources/assets/` | 图标、标题、背景、logo、字标 |
| `runtime/node.exe` | Node ≥ 24（原生类型擦除跑 harness） |
| `BUILD-INFO.json` | 构建时间与版本 |
| `dist\ChangZheng ADM Setup <版本>.exe` | 自解压安装包（~183 MB，含卸载器） |
| `dist\latest.json` | 自动更新清单（version/url/sha256/size） |

构建安装包会顺带跑；只想跳过它：`& $node desktop\tools\build.mjs --no-installer`。

开发时（改 `app/` 立即生效）：

```powershell
& $node desktop\tools\dev.mjs
```

## 外部桌面应用嵌入（Windows）

设置页「外部应用」可以把 Codex 桌面端等原生窗口嵌进 Electron 壳：

- 自动探测常见 Codex 安装路径；也可以在 `config.json` 里配置：
  ```json
  "externalApps": [
    {
      "id": "codex",
      "title": "Codex 桌面端",
      "command": "C:\\Users\\me\\AppData\\Local\\Programs\\codex\\Codex.exe",
      "args": [],
      "windowTitle": "Codex",
      "dark": true
    }
  ]
  ```
- 启动后用 Win32 `SetParent` 嵌入主窗口，按页面占位区域移动/缩放；每次渲染/滚动会重新对齐。
- 深色主题：对支持的窗口设置 `DWMWA_USE_IMMERSIVE_DARK_MODE`；壳自身主题不变。
- 截图：`PrintWindow(PW_RENDERFULLCONTENT)` 保存到 `%APPDATA%/ChangZheng ADM/screenshots/` 并在页面预览。
- 生命周期：关闭 → detach + WM_CLOSE；分离 → 只 detach；退出应用 → detach（不误关未保存窗口）。
- 限制：Windows 专用；GPU 加速窗口的 PrintWindow 可能截到黑屏；Codex 路径是启发式探测。

## 运行期

- **工作区**：默认 `%USERPROFILE%\ChangZhengADM`，首次启动会建目录、写一个 README。
  agent 的读写边界、`.harness/` 会话与账本都在这里。启动时用
  `--workspace <dir>` 显式传给 harness（DSH 式：规范路径 + 稳定 id，记录在 `.harness/workspace.json`）。
- **配置**：`%APPDATA%\ChangZheng ADM\config.json`；界面里改：标题条「设置」→「应用设置」。
- **日志**：`%APPDATA%\ChangZheng ADM\logs\server.log`（超过 5 MB 轮转一次）。
- **服务**：子进程 `runtime/node.exe resources/harness/src/cli/main.ts --serve --port 0 --workspace <dir> ...`，
  主进程从 stdout 里解析 `Web UI: http://…` 再加载；退出时按进程树 `taskkill`。

## 启动器与兼容

用户双击的是 `ChangZheng ADM.exe`（启动器），真正的 Electron 是 `ChangZheng ADM App.exe`。

- 启动器从子进程环境里删除 `ELECTRON_RUN_AS_NODE`（DSH 这类宿主会全局设置它，否则 Electron 会以 Node 模式秒退）；
- App exe 的 `RunAsNode` fuse 已关闭，双保险；
- 先正常启动；若 15 秒内以 `0x80000003`/`0xC0000005` 退出，自动加 `--no-sandbox` 重试；
- 正常桌面第一次就成功，不会无端关闭沙箱；受限会话才走回退。

## 安装包（自解压）

产物 `dist\ChangZheng ADM Setup <版本>.exe`（约 183 MB），**按用户安装**到
`%LOCALAPPDATA%\Programs\ChangZheng ADM`，不需要管理员权限；带桌面/开始菜单快捷方式、
HKCU 卸载项与 `Uninstall.exe`。

结构是 `Setup.exe`（csc 编译的 WinForms 安装器）+ `payload.zip`（整个应用 + 卸载器）+
32 字节尾部（`ADMZIP01` + zip 偏移 + zip 长度）。运行时从自身尾部读载荷：

- 临时目录不可写时，自动退到安装包所在目录，再退到 `%LOCALAPPDATA%`；
- `/S` 静默安装（自动更新用），`/R` 安装后启动；
- `ADM_INSTALL_DIR` 可覆盖安装目录（测试/绿色安装用）。

不用 NSIS：NSIS 3.11 是 32 位，300 MB 以上的安装包在算 CRC 时
`error creating mmap`；Inno/7zSD SFX 也分别卡在静默安装和配置解析上。
自解压方案每一步都可日志、可测试。

## 系统托盘

- 常驻托盘（图标 `resources/assets/icon.ico`），tooltip 带版本号；
- **关闭窗口只收进托盘**（首次弹一次气泡），进程和本地服务继续跑；
- 托盘菜单：打开主窗口 / 新建会话 / 设置 / 重启 agent 服务 / 检查更新 / 退出；
- 单击/双击图标恢复窗口；退出走托盘或菜单（`before-quit` 里 `quitting = true`）。

## 自动更新

- 入口：设置 → 更新 填 `latest.json` 地址；`帮助 → 检查更新…`；配置了更新源时启动 8 秒后静默检查。
- 清单：`{ version, notes, url, sha256, size }`；`url` 支持 `https://`、本地路径、`file://`。
- 流程：版本比较 → 提示 → 下载 → sha256 + 大小校验 → `Setup.exe /S /R` 覆盖安装并重启。
- 构建时设置 `UPDATE_BASE_URL` 会把 `url` 写成 `<base>/<安装包名>`；不设则留空（避免指向不存在的地址）。
- 更新器逻辑在 `app/updater.js`，单测覆盖版本比较、清单校验、本地下载与篡改检测。

## exe 图标

构建时用 `rcedit` 把 `icon.ico` 的 7 个尺寸写进 `ChangZheng ADM App.exe` / 启动器的 `RT_GROUP_ICON`，
并写 ProductName/FileDescription/版本信息（资源管理器属性页可见）。窗口图标与快捷方式仍用同一个 ico。

## UI 几何（照 DSH）

| 项 | 值 |
|---|---|
| caption 标题条 | 40px；`-webkit-app-region: drag`；`--adm-titlebar` |
| 标题条内容 | 侧栏开关 · 会话/应用/编辑/设置菜单 · 居中标题 · 自绘窗口按钮 |
| 内容圆角 | 16px，只圆中栏左上角（`--adm-radius`） |
| 侧栏 | 默认 280，可拖 264–420；桌面端不画右边框 |
| 边框/分隔 | 0.5px |
| 菜单 | 12px 圆角 + 28px blur + 0.5px 描边 + 投影；点外面/Esc 关闭 |
| 品牌 | 标题图裁出的**字标**放在侧栏顶部（DSH 的 deepseek HARNESS 位置）；点击 = 新对话 |
| 新对话主视觉 | 两行像素艺术字（点阵 → SVG rect，418 个），点它也开始新对话 |

## 几个刻意的决定

1. **不用 DSH 装的那份 Electron**：它的 exe 开了 `only load app from asar` + asar 完整性校验，
   换掉 `resources/app.asar` 会静默退出。构建脚本直接取官方 zip，用自带的 `asar.mjs` 打包。
2. **服务跑在子进程，不跑在 Electron 主进程里**：harness 依赖 Node 24 的类型擦除，Electron 自带
   Node 版本不可控；子进程还让「重启服务」变得干净（不会把窗口一起重启）。
3. **ready 之前先建 userData 目录**：实测 Electron 44 / Windows 11 上首次自动创建该目录会在
   ready 前 `0xC0000005` 崩溃（双击没反应）。`main.js` 里预建一次即可。
4. **主题用注入 `<style>`，不用 `insertCSS`**：`insertCSS` 的 `:root` 会被页面自己的 `ui.css`
   盖掉（作者/用户源都试过），追加同源 `<style>` 才能稳定覆盖。
5. **自绘窗口按钮**：一开始用 `titleBarStyle: 'hidden'` + `titleBarOverlay` 叠原生按钮，
   但截图里看不到、也没法测；改成 46×40 自绘按钮 + IPC（最小化/最大化/关闭），行为确定。
6. **caption 必须让位**：标题条是 `position: fixed`，frame 要 `margin-top: 40px`；
   第一版忘了，首个导航项和中间顶栏被盖住。
7. **像素艺术字是矢量不是图片**：把 18px 点阵二值化后按行合并成 SVG 矩形，颜色走 CSS 变量、缩放不糊；生成器在 `desktop/tools/make-hero.py`。
8. **红色只是主题层**：`theme.css` 只覆盖 token 与标题条/菜单材质，不改 harness 的布局规则；
   空状态才铺品牌背景图，避免影响阅读。
9. **安装包自己写，不用 NSIS**：NSIS/Inno/7zSD 在这个环境分别卡在 mmap、静默安装、配置解析；
   自解压 Setup 用 csc 编译，载荷/偏移/校验都能单测，且不需要用户装打包器。
10. **托盘不是"最小化"**：关窗只隐藏，服务继续跑；真正退出必须走托盘/菜单，避免长任务被误杀。
11. **兼容回退放在启动器里**：主进程崩了以后没有 JS 可执行；启动器先正常启、崩了再带 `--no-sandbox` 重试，正常桌面不牺牲沙箱。

## 已知限制

- 安装包**没有代码签名**：SmartScreen 可能提示"未知发布者"；正式分发需要签名证书。
- 自动更新不内置服务器：需要自己托管 `latest.json` 与安装包；`url` 为空时只提示"没有配置更新源"。
- 安装包约 183 MB（Electron 体积），首次安装要解压，不是增量更新。
- exe 图标已写入；但任务栏/开始菜单缓存可能需要重新登录或重启资源管理器才刷新。
- 在受限桌面会话里启动器可能回退到 `--no-sandbox`（这是为了能启动；正常桌面不会）。
- 在受限环境（例如由别的沙箱拉起的子进程）里 Chromium 可能起不来：可加
  `--no-sandbox --disable-gpu`，并设 `ADM_ALLOW_MULTI=1` 跳过单实例锁的权限问题。
  正常桌面双击不需要这些。
- 单实例锁：同一份配置只允许一个窗口；第二个实例会把已有窗口提到前面。
