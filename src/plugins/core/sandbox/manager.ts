/**
 * 沙箱选择：按平台挑后端，挑不到就**拒绝执行**。
 *
 * "挑不到"是一个必须显式暴露的结果：静默降级成裸跑，比没有沙箱更危险，
 * 因为用户会以为自己在隔离里。
 */

import { existsSync } from 'node:fs';
import { delimiter, join, isAbsolute } from 'node:path';
import { HarnessError } from '../../../kernel/ids.ts';
import type { ConfineRequest, ConfineResult, SandboxBackend, SandboxCapabilities, SandboxEnvironment, SandboxWorld } from './types.ts';
import { passthroughBackend, bwrapBackend, seatbeltBackend, wslBackend } from './backends.ts';

/** 只用文件系统探测，不 spawn —— 这样在禁止子进程的环境里也能判断"有没有装" */
export function createHostEnvironment(): SandboxEnvironment {
  return {
    platform: process.platform,
    async commandExists(command: string): Promise<boolean> {
      if (isAbsolute(command)) return existsSync(command);
      const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
      const extensions =
        process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
      for (const dir of dirs) {
        for (const ext of extensions) {
          if (existsSync(join(dir, command + ext))) return true;
        }
        if (existsSync(join(dir, command))) return true;
      }
      return false;
    },
  };
}

export interface SandboxStatus {
  backend: string | null;
  world: SandboxWorld;
  reason: string;
  capabilities: SandboxCapabilities;
}

const NO_CAPABILITIES: SandboxCapabilities = { read: false, write: false, network: false };

export class SandboxManager {
  private env: SandboxEnvironment;
  private backends: SandboxBackend[];
  private cached: SandboxStatus | null = null;

  constructor(options: { env?: SandboxEnvironment; backends?: SandboxBackend[] } = {}) {
    this.env = options.env ?? createHostEnvironment();
    this.backends = options.backends ?? [bwrapBackend, seatbeltBackend, wslBackend];
  }

  async status(): Promise<SandboxStatus> {
    if (this.cached) return this.cached;
    const reasons: string[] = [];
    for (const backend of this.backends) {
      if (backend.platform !== this.env.platform) {
        reasons.push(`${backend.name}: 平台不适用`);
        continue;
      }
      const availability = await backend.available(this.env);
      if (availability.available) {
        this.cached = {
          backend: backend.name,
          world: backend.world,
          reason: '',
          capabilities: backend.capabilities ?? NO_CAPABILITIES,
        };
        return this.cached;
      }
      reasons.push(`${backend.name}: ${availability.reason ?? '不可用'}`);
    }
    this.cached = {
      backend: null,
      world: 'host',
      reason: reasons.join('；') || '没有候选后端',
      capabilities: NO_CAPABILITIES,
    };
    return this.cached;
  }

  async world(): Promise<SandboxWorld> {
    const status = await this.status();
    return status.world;
  }

  async confine(request: ConfineRequest): Promise<ConfineResult> {
    // danger-full-access 是"我明确知道没有隔离"，走直通，但 enforcement 如实报 none
    if (request.policy.mode === 'danger-full-access') {
      return passthroughBackend.confine(request);
    }

    const status = await this.status();
    if (!status.backend) {
      throw new HarnessError(
        'SANDBOX_UNAVAILABLE',
        `没有可用的沙箱后端（${status.reason}）。` +
          '要么先装 WSL / bubblewrap，要么用 --sandbox danger-full-access 显式放弃隔离（仍会走审批）。',
      );
    }

    const backend = this.backends.find((candidate) => candidate.name === status.backend)!;
    return backend.confine(request);
  }
}

