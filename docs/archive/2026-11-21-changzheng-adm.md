# ChangZheng ADM 会话归档（2026-11-21）

> 归档时间：2026-11-21 23:05（Asia/Shanghai）
> 仓库：`C:\Users\Administrator\Desktop\ChangZhengAdm`
> 最终版本：M25 · 172 个测试全绿
> 状态：桌面端、安装包、托盘、自动更新已完成；API key 已写入本机配置，等待真实模型测试

## 0. 一句话

从"读项目、对齐文档"开始，先修 Web 的真实缺陷，再做一个带 DSH 风格 UI 的 Windows 桌面应用，
补齐 exe 图标 / 安装包 / 托盘 / 自动更新，最后定位并修掉"双击打不开"。

## 1. 对话主线

| # | 请求 | 结果 |
|---|---|---|
| 1 | 阅读文件、熟悉项目 | 读完 `src/core`、`src/web`、`test`、`docs`，确认是事件日志内核 + CLI + SSE Web UI + 桌面壳的仓库 |
| 2 | 先做 ③，再修 Web 真实缺陷 | 文档与代码对齐（M20），随后修掉 8 个真实 Web 缺陷 |
| 3 | 按 DSH 写一个 Windows 应用（资源在 `resource/`） | Electron 44.7.0 干净发行版 + 自带 Node + asar 打包，红色主题 |
| 4 | 左上角换成 `resource` 标题图，按 DSH 风格补 UI、美化边框 | M22：40px caption、会话/应用/编辑/设置菜单、280 侧栏、16px 圆角、0.5px 边框、应用内设置 |
| 5 | 点左上角开新对话，换成 DSH「探索未知之境」式艺术字，像素风，文字「革命尚未成功，同志仍需努力」 | M23：18px 点阵 → 418 个 SVG 矩形；点艺术字或字标都开新对话 |
| 6 | 输入框提示改成「欢迎回来，指挥员同志，让我们构建什么」 | 已改，快捷键提示保留在右下角 |
| 7 | 继续做安装包/自动更新、exe 图标、系统托盘 | M24：rcedit 图标/版本、自解压安装包、托盘、latest.json 自动更新 |
| 8 | "怎么打不开" | M25：定位 `ELECTRON_RUN_AS_NODE=1`、Chromium 沙箱 `0x80000003`、resedit 破坏 PE 三个叠加问题；启动器 + fuse + rcedit 修好 |
| 9 | 把 API key 配到桌面目录，去测试 | 配置已写入本机 `%APPDATA%\ChangZheng ADM\config.json`（key 35 字符；未写入仓库） |
| 10 | 归档对话 | 本文件 |

## 2. Web 修复（M20）

在 `src/web/app.js` / `server.ts` / `test/` 里修的实际问题：

1. 最终回答在收尾时消失（没监听 `assistant/message`，live 状态被提前清掉）。
2. 审批只有一个槽位（多个 `approval` 会互相覆盖）。
3. `profilePath` 被任务图复用，切换 profile 后图路径错。
4. 运行视图不是实时（没有接 run SSE）。
5. 901–1024px 宽度下侧栏进入死区。
6. 重复的 renderer 路由。
7. 坏 JSON 被静默吞掉（应报错）。
8. `startRun` 参数未校验。

同时把文档口径统一为物理行数，测试数从当时的 150 左右涨到 M20 的 161。

## 3. 桌面应用（M21–M22）

- **Electron 用官方干净发行版**：DSH 自带的 Electron 开了 `only load app from asar` + 完整性校验，
  换 `app.asar` 会静默退出，不能复用。
- **服务跑子进程**：`runtime/node.exe` 跑 `resources/harness/src/cli/main.ts --serve --port 0`，
  主进程解析 `Web UI: http://…` 后加载；重启服务不会把窗口一起重启。
- **userData 预创建**：Electron 44 / Windows 11 首次自动创建 `%APPDATA%` 会在 ready 前
  `0xC0000005` 崩溃（表现为双击没反应），`main.js` 里先建一次。
- **主题注入 `<style>`**：`insertCSS` 的 `:root` 会被页面 `ui.css` 盖掉，追加同源 style 才稳定。
- **品牌资源**：`resource/icon/icon_512.png` → `icon.ico` / `logo.png`；`resource/标题.png` →
  `wordmark.png`；`resource/backround.png` → 启动页/空状态背景。

### UI 几何（照 DSH）

| 项 | 值 |
|---|---|
| caption 标题条 | 40px，`-webkit-app-region: drag` |
| 内容圆角 | 16px，只圆中栏左上角 |
| 侧栏 | 默认 280，可拖 264–420；桌面端不画右边框 |
| 边框/分隔 | 0.5px |
| 菜单 | 12px 圆角 + 28px blur + 投影；点外/Esc 关闭 |
| 标题条 | 侧栏开关 · 会话/应用/编辑/设置 · 居中标题 · 46×40 自绘窗口按钮 |
| 品牌 | 标题图字标在侧栏顶部；**点击 = 新对话** |

设置是应用内页面 `/settings`，分「通用 / 模型 / Agent / 更新 / 关于」；保存即重启服务。

## 4. 像素艺术字（M23）

- 用 18px 黑体渲染「革命尚未成功 / 同志仍需努力」→ 阈值二值化 → 按行合并成 **418 个 SVG `<rect>`**。
- 第一行米白 `--mh-text`，第二行品牌红 `--mh-accent`；宽度 `min(340px, 64vw)`。
- 生成器：`desktop/tools/make-hero.py`（改文案时 `--js` 输出一行常量替换）。
- 新对话 / 空会话显示主视觉；点艺术字或侧栏字标都 `newSession()`。
- 空会话标题回落成「新对话」/「新会话」，不再显示 `sess_…`。
- 输入框占位符：`欢迎回来，指挥员同志，让我们构建什么`。

## 5. 安装包、图标、托盘、自动更新（M24）

### exe 图标与版本

- 构建时用 **rcedit**（M24 最初用 resedit，M25 更换）把 `icon.ico` 的 7 个尺寸写进
  `ChangZheng ADM App.exe`，并写 ProductName / FileDescription / FileVersion。
- 用 `ExtractAssociatedIcon` 回读验证：32×32 是红方头像。

### 自解压安装包

产物：`dist\ChangZheng ADM Setup 0.1.0.exe`（约 183 MB）。

- 按用户安装到 `%LOCALAPPDATA%\Programs\ChangZheng ADM`，不需要管理员；
- 桌面/开始菜单快捷方式、HKCU 卸载项、`Uninstall.exe`；
- 结构：`Setup.exe`（C# WinForms，csc 编译）+ `payload.zip` + 32 字节尾部
  （`ADMZIP01` + zip 偏移 + zip 长度）；
- 参数：`/S` 静默、`/R` 装完启动；`ADM_INSTALL_DIR` 覆盖安装目录（测试/绿色安装）；
- 临时目录不可写时，退到安装包所在目录，再退到 `%LOCALAPPDATA%`。

为什么没用 NSIS：NSIS 3.11 是 32 位，300MB+ 安装包算 CRC 时 `error creating mmap`；
Inno 静默安装 exit 1；7zSD SFX 的配置解析不可靠。自解压方案每一步都可日志、可测试。

### 托盘

- 常驻 `icon.ico`，tooltip 带版本；
- **关闭窗口只收进托盘**（首次气泡提示），服务继续跑；
- 菜单：打开 / 新建会话 / 设置 / 重启 agent 服务 / 检查更新 / 退出。

### 自动更新

- 设置 → 更新填 `latest.json` 地址；`帮助 → 检查更新…`；配置了更新源时启动 8 秒后静默检查。
- 清单：`{ version, notes, url, sha256, size }`；`url` 支持 `https://`、本地路径、`file://`。
- 流程：版本比较 → 下载 → sha256 + 大小校验 → `Setup.exe /S /R`。
- 构建时设 `UPDATE_BASE_URL` 才会写 `url`；不设则留空，避免指向不存在的地址。
- 更新器模块：`desktop/app/updater.js`，5 条单测覆盖版本比较、清单校验、本地下载、篡改检测。

## 6. "双击打不开"的根因（M25）

三个问题叠加，单独测任何一个都会误判：

| 现象 | 根因 | 修法 |
|---|---|---|
| 双击秒退，退出码 9 | 宿主全局 `ELECTRON_RUN_AS_NODE=1`，Electron 以 Node 模式跑 | App exe 关 `RunAsNode` fuse；启动器从子进程环境删除该变量 |
| `0x80000003` / `0xC0000005` | 受限桌面会话里 Chromium 沙箱初始化失败；`--disable-gpu` 单独不够，必须 `--no-sandbox` | 启动器先正常启；15 秒内以这两个码退出就自动加 `--no-sandbox` 重试 |
| 打图标后启动崩 | resedit 重写 PE 资源破坏 Electron 44 启动（图标提取却正常） | 换 electron 官方 rcedit |

最终结构：

- `ChangZheng ADM.exe`：**启动器**（约 230 KB），用户双击它；
- `ChangZheng ADM App.exe`：真正的 Electron；
- 启动器清环境变量；正常桌面第一次启动不会无端关闭沙箱；受限会话才回退；
- 安装器/卸载器同时结束启动器和 App；
- 自动更新 `/R` 启动的也是启动器。

## 7. 最终产物与配置

| 路径 | 说明 |
|---|---|
| `dist\ChangZheng ADM\ChangZheng ADM.exe` | 启动器（232,960 字节） |
| `dist\ChangZheng ADM\ChangZheng ADM App.exe` | Electron（246,402,560 字节） |
| `dist\ChangZheng ADM Setup 0.1.0.exe` | 自解压安装包（192,447,945 字节，约 183 MB） |
| `dist\latest.json` | 更新清单；sha256 `4a00f6ff…931f`，size 与安装包一致 |
| `%APPDATA%\ChangZheng ADM\config.json` | 应用配置；apiKey 已配置（35 字符，不落仓库） |
| `%USERPROFILE%\ChangZhengADM` | 默认工作区（profiles.json、会话、账本） |
| `%APPDATA%\ChangZheng ADM\logs\server.log` | 本地服务日志 |

配置当前：`baseUrl=https://api.deepseek.com/v1`，`profileId=implement`，`model` 留空
（由 profile 的 `deepseek-chat` 兜底），`workspace=C:\Users\Administrator\ChangZhengADM`。

## 8. 验证

- **172 个测试全绿**（`node --test --test-isolation=none test/*.test.ts`）。
- 安装器 `/S` 安装 exit 0，启动器 + App + 卸载器齐全；`/S` 卸载 exit 0，目录删除。
- 启动器在 `ELECTRON_RUN_AS_NODE=1` 下能开窗（自动回退 `--no-sandbox`）。
- 托盘日志出现 `[tray] 已创建` / `[tray] 窗口已收进托盘`。
- `latest.json` 的 sha256、size 与安装包一致。
- 文档同步到 M25：`docs/README.md`、`docs/audit.md`、`docs/milestones.md`、`docs/ui.md`、
  `desktop/README.md`。

## 9. 待办 / 已知限制

1. **真实模型测试**：key 已配，但还没有用真实 API 跑一轮（下一步就是用户去测）。
2. **代码签名**：安装包/启动器未签名，SmartScreen 可能提示"未知发布者"。
3. **更新源**：没有内置服务器，需要自己托管 `latest.json` + 安装包；`url` 为空时只提示未配置。
4. **全量更新**：安装包 183 MB，不是增量。
5. **受限会话**：启动器可能回退 `--no-sandbox`（正常桌面不会）。
6. **版本号**：发布新版本前要同步改 `desktop/app/package.json`、安装包和 `latest.json` 的 version。
7. **任务栏图标缓存**：改 exe 图标后可能需要重启资源管理器才刷新。

## 10. 复现命令

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'

# 构建（桌面依赖：cd desktop; pnpm install；需要 .NET Framework csc、7-Zip）
& $node desktop\tools\build.mjs

# 只构建绿色目录，不打包安装器
& $node desktop\tools\build.mjs --no-installer

# 运行
& ".\dist\ChangZheng ADM\ChangZheng ADM.exe"

# 测试
$files = @('acceptance','app','approvals','baseline','bench','compact','desktop','exports','ledger','loop','mcp','orchestrator','profile','renderers','repair','sandbox','schedule','search','session','tokens','tools','updater','web','wiring') | ForEach-Object { "test/$_.test.ts" }
& $node --test --test-isolation=none @files

# 静默安装到指定目录（测试/受限环境）
$env:ADM_INSTALL_DIR = 'C:\temp\adm'
& ".\dist\ChangZheng ADM Setup 0.1.0.exe" /S
```

## 11. 安全说明

- 本归档**不包含完整 API key**；key 只存在本机 `%APPDATA%\ChangZheng ADM\config.json`，没有写进仓库。
- 如果这个仓库要分享，先确认 `config.json`、`.harness/`、`dist/` 不在提交范围内
  （`.gitignore` 已忽略 `dist/`、`.harness/`、`desktop/.cache/` 等）。
