/**
 * 生成工具插件：校验 → 落盘 → 契约测试（子进程）→ 安装。
 *
 * 纪律：
 * - 生成物先活在 gate 目录，不参与运行；
 * - 契约测试在独立 node 子进程里跑，stdout/stderr 落文件（不依赖管道，兼容受限环境）；
 * - 安装才写 `.harness/plugins/<id>/` 与 `.harness/plugins.json`（原子 + fsync）；
 * - 内容不做审查（用户明确要求不限制），但结构、路径、体积必须过关。
 */

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessError } from '../../kernel/ids.ts';

export interface ToolTestCase {
  name: string;
  args: Record<string, unknown>;
  expectError?: boolean;
}

export interface ToolArtifact {
  pluginId: string;
  /** 语义化版本；升级时旧目录会备份 */
  version?: string;
  title?: string;
  description?: string;
  files: Record<string, string>;
  cases: ToolTestCase[];
}

export interface ContractCaseResult {
  name: string;
  ok: boolean;
  valuePreview?: string;
  error?: string;
}

export interface ContractResult {
  ok: boolean;
  toolNames: string[];
  results: ContractCaseResult[];
  error?: string;
  timedOut?: boolean;
  status?: number | null;
}

const PLUGIN_ID = /^[a-z][a-z0-9._-]{1,40}$/;
const MAX_FILES = 20;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_CASES = 10;

export function validateToolArtifact(input: unknown): ToolArtifact {
  const raw = input as ToolArtifact;
  if (!raw || typeof raw !== 'object') throw new HarnessError('ARTIFACT_INVALID', 'artifact 必须是对象');
  if (typeof raw.pluginId !== 'string' || !PLUGIN_ID.test(raw.pluginId)) {
    throw new HarnessError('ARTIFACT_INVALID', 'pluginId 必须形如 my-tool（小写字母开头，允许 - . _）');
  }
  if (!raw.files || typeof raw.files !== 'object' || Array.isArray(raw.files)) {
    throw new HarnessError('ARTIFACT_INVALID', 'files 必须是 相对路径 → 内容 的对象');
  }
  const files: Record<string, string> = {};
  const entries = Object.entries(raw.files);
  if (entries.length === 0 || entries.length > MAX_FILES) {
    throw new HarnessError('ARTIFACT_INVALID', `files 数量必须在 1..${MAX_FILES}`);
  }
  for (const [rawPath, content] of entries) {
    if (typeof content !== 'string') throw new HarnessError('ARTIFACT_INVALID', `files[${rawPath}] 必须是字符串`);
    const path = rawPath.replace(/\\/g, '/');
    const segments = path.split('/');
    if (path.startsWith('/') || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      throw new HarnessError('ARTIFACT_INVALID', `路径不合法：${rawPath}`);
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) {
      throw new HarnessError('ARTIFACT_INVALID', `文件过大：${rawPath}`);
    }
    files[path] = content;
  }
  if (!files['index.ts']) throw new HarnessError('ARTIFACT_INVALID', 'files 必须包含 index.ts');

  const rawCases = Array.isArray(raw.cases) ? raw.cases : [];
  if (rawCases.length === 0 || rawCases.length > MAX_CASES) {
    throw new HarnessError('ARTIFACT_INVALID', `cases 数量必须在 1..${MAX_CASES}`);
  }
  const cases: ToolTestCase[] = rawCases.map((item, index) => {
    const record = item as ToolTestCase;
    if (!record || typeof record.name !== 'string' || !record.name.trim()) {
      throw new HarnessError('ARTIFACT_INVALID', `cases[${index}].name 不能为空`);
    }
    if (record.args !== undefined && (typeof record.args !== 'object' || Array.isArray(record.args))) {
      throw new HarnessError('ARTIFACT_INVALID', `cases[${index}].args 必须是对象`);
    }
    return {
      name: record.name,
      args: record.args ?? {},
      expectError: Boolean(record.expectError),
    };
  });

  return {
    pluginId: raw.pluginId,
    version: typeof raw.version === 'string' ? raw.version : undefined,
    title: typeof raw.title === 'string' ? raw.title : undefined,
    description: typeof raw.description === 'string' ? raw.description : undefined,
    files,
    cases,
  };
}

/** 把产物落到目标目录（gate/<candidateId>/tool 或 .harness/plugins/<id>） */
export function writeToolArtifact(dir: string, artifact: ToolArtifact): void {
  for (const [path, content] of Object.entries(artifact.files)) {
    const file = join(dir, path);
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'w');
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
}

const RUNNER = `import { pathToFileURL } from 'node:url';
const entry = process.argv[2];
const casesJson = process.argv[3];
const cwd = process.argv[4];
const cases = JSON.parse(casesJson);
const report = (payload) => { process.stdout.write('__CONTRACT__' + JSON.stringify(payload) + '\\n'); };
try {
  const mod = await import(pathToFileURL(entry).href + '?contract=' + Date.now());
  const plugin = mod.default ?? mod.plugin;
  if (!plugin || typeof plugin.setup !== 'function' || typeof plugin.id !== 'string') {
    throw new Error('插件必须导出 { id, setup }');
  }
  const registry = new Map();
  const noop = () => () => {};
  const ctx = {
    id: plugin.id, config: {}, log: () => {}, effect: (fn) => fn,
    service: () => undefined, provide: () => noop(),
    tools: { register: (tool) => { if (registry.has(tool.name)) throw new Error('工具重名：' + tool.name); registry.set(tool.name, tool); return noop(); }, catalog: () => [...registry.values()] },
    prompt: { section: noop, sections: () => [] },
    modes: { register: noop, list: () => [] },
    llm: { register: noop, get: () => undefined },
    sandbox: { register: noop, get: () => undefined },
    commands: { register: noop, list: () => [] },
    web: { route: noop, routes: () => [] },
    presets: { register: noop, get: () => undefined },
    events: { on: noop },
  };
  await plugin.setup(ctx, {});
  const results = [];
  for (const testCase of cases) {
    const tool = registry.get(testCase.tool) ?? [...registry.values()][0];
    if (!tool) { results.push({ name: testCase.name, ok: false, error: '插件没有注册任何工具' }); continue; }
    let caught = null;
    let value = null;
    try {
      value = await Promise.race([
        tool.run(testCase.args ?? {}, { signal: new AbortController().signal, sessionId: 'contract', cwd, callId: testCase.name }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('case 超时')), 5000)),
      ]);
    } catch (error) {
      caught = error;
    }
    const ok = testCase.expectError ? Boolean(caught) : !caught;
    if (!ok) {
      results.push({ name: testCase.name, ok: false, error: String(caught ? (caught.message ?? caught) : '预期报错但没有报错').slice(0, 300) });
      continue;
    }
    let preview = '';
    try { preview = JSON.stringify(value); } catch { preview = String(value); }
    results.push({ name: testCase.name, ok: true, valuePreview: String(preview).slice(0, 300) });
  }
  report({ ok: results.every((item) => item.ok), toolNames: [...registry.keys()], results });
} catch (error) {
  report({ ok: false, toolNames: [], results: [], error: String(error && error.message ? error.message : error).slice(0, 500) });
  process.exitCode = 1;
}
`;

export interface ContractOptions {
  /** 契约测试的工作目录（默认产物目录） */
  workspace: string;
  timeoutMs?: number;
}

/**
 * 在独立 node 子进程里加载插件并跑契约用例。
 * stdout/stderr 落文件而不是管道：受限环境里管道可能被沙箱拒绝。
 */
export function runContractTests(artifact: ToolArtifact, dir: string, options: ContractOptions): ContractResult {
  const runner = join(dir, '__contract.mjs');
  const fd = openSync(runner, 'w');
  try {
    writeSync(fd, RUNNER);
  } finally {
    closeSync(fd);
  }

  const outFile = join(dir, '__contract.out');
  const errFile = join(dir, '__contract.err');
  const outFd = openSync(outFile, 'w');
  const errFd = openSync(errFile, 'w');
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(
      process.execPath,
      [runner, join(dir, 'index.ts'), JSON.stringify(artifact.cases), options.workspace],
      {
        cwd: options.workspace,
        stdio: ['ignore', outFd, errFd],
        timeout: options.timeoutMs ?? 20_000,
        windowsHide: true,
      },
    );
  } finally {
    closeSync(outFd);
    closeSync(errFd);
  }

  const stdout = safeRead(outFile);
  const stderr = safeRead(errFile);
  const line = stdout.split('\n').filter((item) => item.startsWith('__CONTRACT__')).pop();
  if (!line) {
    const timedOut = Boolean((result as { error?: { code?: string } }).error && ((result as { error?: { code?: string } }).error!.code === 'ETIMEDOUT'));
    return {
      ok: false,
      toolNames: [],
      results: [],
      timedOut,
      status: result.status,
      error: `${timedOut ? '契约测试超时' : '契约测试没有输出'}${stderr.trim() ? `：${stderr.trim().slice(0, 300)}` : ''}`,
    };
  }
  try {
    const parsed = JSON.parse(line.slice('__CONTRACT__'.length)) as ContractResult;
    return { ...parsed, status: result.status };
  } catch {
    return { ok: false, toolNames: [], results: [], status: result.status, error: '契约测试输出不是 JSON' };
  }
}

/** 安装：写插件目录 + 原子更新 .harness/plugins.json；已有同 id 时先备份旧版本 */
export function installToolArtifact(
  workspace: string,
  artifact: ToolArtifact,
): { pluginId: string; version: string; dir: string; entry: string; configPath: string } {
  const version = artifact.version ?? '1.0.0';
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]{0,40}$/.test(version)) {
    throw new HarnessError('TOOL_ARTIFACT_INVALID', `artifact.version 不合法：${version}`);
  }
  const pluginsDir = join(workspace, '.harness', 'plugins');
  const dir = join(pluginsDir, artifact.pluginId);
  if (existsSync(dir)) {
    const backupDir = join(pluginsDir, '.backup');
    mkdirSync(backupDir, { recursive: true });
    renameSync(dir, join(backupDir, `${artifact.pluginId}-${Date.now().toString(36)}`));
  }
  writeToolArtifact(dir, artifact);

  const configPath = join(workspace, '.harness', 'plugins.json');
  let raw: { version?: number; plugins?: Array<Record<string, unknown>> } = { version: 1, plugins: [] };
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8')) as typeof raw;
  } catch {
    // 没有就新建
  }
  const entry = `plugins/${artifact.pluginId}/index.ts`;
  const entries = (Array.isArray(raw.plugins) ? raw.plugins : []).filter((plugin) => plugin.id !== artifact.pluginId);
  entries.push({
    id: artifact.pluginId,
    version,
    title: artifact.title ?? artifact.pluginId,
    description: artifact.description ?? '生成工具插件（经门控批准）',
    entry,
    enabled: true,
  });
  const text = `${JSON.stringify({ version: raw.version ?? 1, plugins: entries }, null, 2)}\n`;
  const tmp = `${configPath}.tmp`;
  const fd2 = openSync(tmp, 'w');
  try {
    writeSync(fd2, text);
    fsyncSync(fd2);
  } finally {
    closeSync(fd2);
  }
  renameSync(tmp, configPath);
  return { pluginId: artifact.pluginId, version, dir, entry, configPath };
}

/** 卸载生成工具插件（删目录 + 清单条目）；用于策略回滚/人工清理 */
export function uninstallToolArtifact(
  workspace: string,
  pluginId: string,
): { pluginId: string; removedDir: boolean; removedEntry: boolean; configPath: string } {
  if (!/^[a-z][a-z0-9._-]{1,40}$/.test(pluginId)) {
    throw new HarnessError('TOOL_ARTIFACT_INVALID', `pluginId 不合法：${pluginId}`);
  }
  const dir = join(workspace, '.harness', 'plugins', pluginId);
  const removedDir = existsSync(dir);
  if (removedDir) rmSync(dir, { recursive: true, force: true });

  const configPath = join(workspace, '.harness', 'plugins.json');
  let removedEntry = false;
  if (existsSync(configPath)) {
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { version?: number; plugins?: Array<Record<string, unknown>> };
      const before = Array.isArray(raw.plugins) ? raw.plugins : [];
      const after = before.filter((plugin) => plugin.id !== pluginId);
      removedEntry = after.length !== before.length;
      if (removedEntry) {
        const tmp = `${configPath}.tmp`;
        const fd = openSync(tmp, 'w');
        try {
          writeSync(fd, `${JSON.stringify({ version: raw.version ?? 1, plugins: after }, null, 2)}\n`);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, configPath);
      }
    } catch {
      // 清单坏了不阻塞目录清理
    }
  }
  return { pluginId, removedDir, removedEntry, configPath };
}

function safeRead(file: string): string {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** 给测试与调用方用：把 file:// URL 拼完整（只校验路径存在性由 writeToolArtifact 负责） */
export function artifactEntryUrl(dir: string): string {
  return pathToFileURL(join(dir, 'index.ts')).href;
}
