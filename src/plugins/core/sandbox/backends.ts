/**
 * 各平台沙箱后端的 argv 构造。
 *
 * 都是纯函数：段位、顺序、挂载点写错一个，隔离就形同虚设，所以这些必须有单测盯着，
 * 而不是"跑起来再说"。
 */

import type { ConfineRequest, ConfineResult, SandboxBackend, SandboxEnvironment } from './types.ts';
import { modeAllowsWrite } from './types.ts';

/* ------------------------------- bubblewrap ------------------------------ */

/** shell 需要的系统只读目录；/home、/root 等含用户密钥的路径刻意不挂 */
const SYSTEM_READ_ROOTS = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt'];

export function buildBwrapArgv(request: ConfineRequest): string[] {
  const { policy, cwd } = request;
  const root = policy.workspaceRoot;
  const argv = [
    'bwrap',
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--new-session',
  ];
  // 默认断网；只有显式 network: 'host' 才共享宿主网络
  if (policy.network !== 'host') argv.push('--unshare-net');
  argv.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');

  // 只挂系统目录与工作区：用户主目录（~/.ssh、浏览器数据）不进沙箱
  const readRoots = [...new Set([...SYSTEM_READ_ROOTS, ...(policy.additionalReadRoots ?? [])])];
  for (const dir of readRoots) argv.push('--ro-bind', dir, dir);

  if (modeAllowsWrite(policy.mode)) {
    argv.push('--bind', root, root);
    for (const extra of policy.additionalWritableRoots ?? []) argv.push('--bind', extra, extra);
  } else {
    argv.push('--ro-bind', root, root);
  }

  argv.push('--chdir', cwd, '--', ...request.argv);
  return argv;
}

export const bwrapBackend: SandboxBackend = {
  name: 'bwrap',
  world: 'linux',
  platform: 'linux',
  capabilities: { read: true, write: true, network: true },
  async available(env) {
    const ok = await env.commandExists('bwrap');
    return ok ? { available: true } : { available: false, reason: '未安装 bubblewrap' };
  },
  confine(request) {
    return {
      argv: buildBwrapArgv(request),
      enforcement: 'full',
      backend: 'bwrap',
      notes: modeAllowsWrite(request.policy.mode)
        ? '只挂系统目录与工作区；默认断网'
        : '只挂系统目录与工作区（只读）',
    };
  },
};

/* -------------------------------- Seatbelt ------------------------------- */

export function buildSeatbeltProfile(policy: ConfineRequest['policy']): string {
  const lines = ['(version 1)', '(deny default)', '(allow process*)', '(allow sysctl-read)', '(allow file-read*)'];
  lines.push('(deny file-write*)');
  // 网络默认被 deny default 挡住，这里写一条显式规则方便审计
  lines.push('(deny network*)');
  if (modeAllowsWrite(policy.mode)) {
    lines.push(`(allow file-write* (subpath "${policy.workspaceRoot}"))`);
    for (const extra of policy.additionalWritableRoots ?? []) {
      lines.push(`(allow file-write* (subpath "${extra}"))`);
    }
  }
  return lines.join('\n');
}

export function buildSeatbeltArgv(request: ConfineRequest): string[] {
  return ['sandbox-exec', '-p', buildSeatbeltProfile(request.policy), '--', ...request.argv];
}

export const seatbeltBackend: SandboxBackend = {
  name: 'seatbelt',
  world: 'host',
  platform: 'darwin',
  capabilities: { read: false, write: true, network: true },
  async available(env) {
    const ok = await env.commandExists('sandbox-exec');
    return ok ? { available: true } : { available: false, reason: 'sandbox-exec 不可用' };
  },
  confine(request) {
    return {
      argv: buildSeatbeltArgv(request),
      enforcement: 'partial',
      backend: 'seatbelt',
      notes: 'sandbox-exec 已被 Apple 标记为弃用；只约束写入与网络，不限制读取',
    };
  },
};

/* ---------------------------------- WSL ---------------------------------- */

/** Windows 路径 → WSL 路径：C:\Users\x → /mnt/c/Users/x */
export function toWslPath(winPath: string): string {
  const normalized = winPath.replace(/\\/g, '/');
  const drive = /^([a-zA-Z]):\/(.*)$/.exec(normalized);
  if (drive) return `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
  return normalized;
}

export function buildWslArgv(request: ConfineRequest, distro?: string): string[] {
  const argv = ['wsl.exe'];
  if (distro) argv.push('-d', distro);
  argv.push('--cd', toWslPath(request.cwd), '--', ...request.argv);
  return argv;
}

export const wslBackend: SandboxBackend = {
  name: 'wsl',
  world: 'linux',
  platform: 'win32',
  capabilities: { read: false, write: false, network: false },
  async available(env) {
    const ok = await env.commandExists('wsl.exe');
    return ok ? { available: true } : { available: false, reason: '未安装 WSL（wsl.exe 不存在）' };
  },
  confine(request) {
    return {
      argv: buildWslArgv(request, process.env.HARNESS_WSL_DISTRO),
      // 只有文件系统还是完整的（/mnt/c 仍可写），所以只能是 partial
      enforcement: 'partial',
      backend: 'wsl',
      notes: 'WSL 只提供 Linux 语义与 cwd，不能阻止命令写 /mnt/c 下其他位置',
    };
  },
};

/* ------------------------------- 直通（无隔离） ------------------------------ */

export function buildPassthroughArgv(request: ConfineRequest): string[] {
  return request.argv;
}

export const passthroughBackend: SandboxBackend = {
  name: 'passthrough',
  world: 'host',
  // 伪平台：manager 只在 danger-full-access 时显式选用
  platform: 'win32',
  capabilities: { read: false, write: false, network: false },
  async available() {
    return { available: true, reason: '无隔离' };
  },
  confine(request) {
    return {
      argv: buildPassthroughArgv(request),
      enforcement: 'none',
      backend: 'passthrough',
      notes: '无隔离：仅限 danger-full-access',
    };
  },
};
