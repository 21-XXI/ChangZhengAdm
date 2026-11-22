/**
 * 环境探测：产出**事实**，不产出决定。
 *
 * 为什么不做"探测完就替你选工具"：那是把模型的判断权收回到 harness 里。
 * 正确分工是 —— 探测给事实，配置给菜单，模型自己做选择。
 * 所以这里只回答"环境是什么"，把"用什么"留给 profile 和 agent。
 *
 * 全部基于文件系统判断（不 spawn）：既快，又能在禁止子进程的环境里工作。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHostEnvironment } from '../sandbox/manager.ts';

export type ShellKind = 'pwsh' | 'powershell' | 'bash' | 'sh' | 'cmd' | 'unknown';

export interface ProbeCheck {
  name: string;
  target: string;
  ok: boolean;
  detail?: string;
}

export interface ProjectEnv {
  os: string;
  arch: string;
  shell: { kind: ShellKind; path?: string };
  packageManager?: string;
  testCommand?: string;
  buildCommand?: string;
  inGit: boolean;
  languages: string[];
  probes: ProbeCheck[];
}

export interface ProbeOptions {
  cwd: string;
  platform?: NodeJS.Platform;
  commandExists?: (command: string) => Promise<boolean>;
}

const LOCKFILES: Array<{ file: string; manager: string }> = [
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'pnpm-workspace.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'bun.lockb', manager: 'bun' },
  { file: 'Cargo.toml', manager: 'cargo' },
  { file: 'go.mod', manager: 'go' },
  { file: 'pyproject.toml', manager: 'uv' },
  { file: 'requirements.txt', manager: 'pip' },
];

function readPackageScripts(cwd: string): Record<string, string> {
  try {
    const raw = readFileSync(join(cwd, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { scripts?: Record<string, string> };
    return parsed.scripts ?? {};
  } catch {
    return {};
  }
}

export async function probeProject(options: ProbeOptions): Promise<ProjectEnv> {
  const cwd = options.cwd;
  const platform = options.platform ?? process.platform;
  const commandExists = options.commandExists ?? createHostEnvironment().commandExists;
  const probes: ProbeCheck[] = [];
  const check = (name: string, target: string, ok: boolean, detail?: string) => {
    probes.push({ name, target, ok, detail });
    return ok;
  };

  // shell：按优先级找一个能用的
  const shellCandidates: ShellKind[] =
    platform === 'win32' ? ['pwsh', 'powershell', 'bash', 'cmd'] : ['bash', 'sh'];
  let shell: ProjectEnv['shell'] = { kind: 'unknown' };
  for (const candidate of shellCandidates) {
    const command = candidate === 'powershell' ? 'powershell.exe' : candidate;
    const exists = await commandExists(command);
    if (check('shell', command, exists)) {
      shell = { kind: candidate };
      break;
    }
  }

  // 包管理器：看锁文件
  let packageManager: string | undefined;
  for (const lock of LOCKFILES) {
    const exists = existsSync(join(cwd, lock.file));
    if (check('lockfile', lock.file, exists)) {
      packageManager = lock.manager;
      break;
    }
  }

  // 语言：按关键文件判断
  const languages: string[] = [];
  for (const [file, language] of [
    ['package.json', 'typescript'],
    ['tsconfig.json', 'typescript'],
    ['Cargo.toml', 'rust'],
    ['go.mod', 'go'],
    ['pyproject.toml', 'python'],
  ] as Array<[string, string]>) {
    if (existsSync(join(cwd, file)) && !languages.includes(language)) languages.push(language);
  }

  const scripts = readPackageScripts(cwd);
  const runner = packageManager === 'pnpm' ? 'pnpm' : packageManager === 'yarn' ? 'yarn' : packageManager === 'bun' ? 'bun' : 'npm';
  let testCommand: string | undefined;
  if (scripts.test && !scripts.test.includes('no test specified')) {
    testCommand = `${runner} test`;
  } else if (packageManager === 'cargo') {
    testCommand = 'cargo test';
  } else if (languages.includes('python')) {
    testCommand = 'pytest';
  }
  if (testCommand) probes.push({ name: 'test', target: testCommand, ok: true });

  const buildCommand = scripts.build ? `${runner} run build` : undefined;
  if (buildCommand) probes.push({ name: 'build', target: buildCommand, ok: true });

  const inGit = existsSync(join(cwd, '.git'));
  check('vcs', '.git', inGit);

  // 显式记录"什么都没探测到"，比留空更有用
  if (shell.kind === 'unknown') {
    probes.push({ name: 'shell', target: '(未探测到)', ok: false, detail: '没有任何已知 shell 出现在 PATH' });
  }

  return {
    os: platform,
    arch: process.arch,
    shell,
    packageManager,
    testCommand,
    buildCommand,
    inGit,
    languages,
    probes,
  };
}

/** 渲染成一段紧凑的上下文（约 8 行），作为稳定前缀注入 */
export function renderProjectEnv(env: ProjectEnv): string {
  const lines = [
    '## 项目环境（探测结果，非假设）',
    `- 平台：${env.os} (${env.arch}) · 版本控制：${env.inGit ? 'git' : '无'}`,
    `- shell：${env.shell.kind}${env.shell.path ? `（${env.shell.path}）` : ''}`,
    `- 包管理器：${env.packageManager ?? '未探测到'} · 语言：${env.languages.join(', ') || '未探测到'}`,
    `- 测试：${env.testCommand ?? '无测试命令'}${env.buildCommand ? ` · 构建：${env.buildCommand}` : ''}`,
    '- 说明：以上是探测到的事实。工具选择由你判断；需要更多事实就自己探测，不要猜。',
  ];
  return lines.join('\n');
}

export function describeProbes(env: ProjectEnv): string {
  return env.probes
    .map((probe) => `${probe.ok ? '✓' : '✗'} ${probe.name}:${probe.target}${probe.detail ? ` — ${probe.detail}` : ''}`)
    .join('\n');
}

/** 目录是否存在且是目录（供 UI 的 scope 选择器用） */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
