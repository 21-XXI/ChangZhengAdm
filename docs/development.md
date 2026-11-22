# 开发与提交

## 环境

- Node ≥ 24（原生 TypeScript 类型擦除）
- 无 npm 运行依赖
- 测试使用 Node 内置 test runner

## 测试

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node --test --test-isolation=none test/*.test.ts
```

当前：**223 个测试全绿**。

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

## 提交前检查

1. `node --test --test-isolation=none test/*.test.ts` 全绿
2. `node --check src/plugins/web/app.js`
3. `node --check desktop/app/main.js`
4. 桌面构建成功
5. 确认 `.harness/`、`dist/`、`desktop/.cache/` 未提交

## 目录约定

- 内核改动进 `src/kernel/`
- 插件实现进 `src/plugins/<plugin>/`
- 新插件入口只装配，子域保持独立
- 过时文档进 `docs/archive/`

## Agent / 外部后端

- Agent 配置：`.harness/agents.json`
- 外部 CLI：`.harness/agent-backends.json`
- 模板：`agent-backends.example.json`
- 说明：[agent-router.md](agent-router.md)

