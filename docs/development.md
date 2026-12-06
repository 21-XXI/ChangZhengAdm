# 开发与提交

## 环境

- Node ≥ 24（原生 TypeScript 类型擦除）
- 运行时依赖仅 `node-pty`（PTY 终端插件用；无原生 PTY 需求时可禁用 external-console）
- 测试使用 Node 内置 test runner

## 测试

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node --test --test-isolation=none test/*.test.ts
```

当前：**344 个测试全绿**。

## 本地运行

```powershell
& $node src/cli/main.ts --serve --port 7799 --workspace .
& $node src/cli/main.ts --mock -p "看看项目"
```

## 桌面构建

```powershell
& $node desktop\tools\build.mjs --no-installer
```

产物：

```text
dist\ChangZheng ADM\ChangZheng ADM.exe
```

完整安装包需要 `pnpm install`（desktop 的 @electron/fuses）、.NET Framework csc、7-Zip。

`node-pty` 是原生依赖：开发机需要 `npm install` 生成/下载 prebuild；桌面构建会把 `node_modules/node-pty` 与 `node-addon-api`、`@xterm/xterm`、`@xterm/addon-fit` 复制到 `resources/harness/node_modules`。Windows 10+ 走 ConPTY。

## 提交前检查

1. `node --test --test-isolation=none test/*.test.ts` 全绿
2. `npm run typecheck`（严格模式；先查 `src`，再用 `tsconfig.test.json` 把 `test` 也纳入）
3. `npm run check`（四个纯 JS 文件的语法检查）
4. `node src/gen-exported-functions.mjs` 后 `git diff --exit-code src/exported-functions.json`
5. 桌面构建成功
6. 确认 `.harness/`、`dist/`、`desktop/.cache/` 未提交

CI（`.github/workflows/ci.yml`）在 Node 24 上跑测试、`npm ci && npm run typecheck`（src + test 两套配置）、语法检查和导出清单新鲜度。

## 目录约定

- 内核改动进 `src/kernel/`
- 插件实现进 `src/plugins/<plugin>/`
- 新插件入口只装配，子域保持独立
- 过时文档进 `_archive/docs/`

## Agent / 外部后端

- Agent 配置：`.harness/agents.json`
- 外部 CLI：`.harness/agent-backends.json`
- 模板：`agent-backends.example.json`
- 说明：[agent-router.md](agent-router.md)

