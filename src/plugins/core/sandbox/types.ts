/**
 * 沙箱 seam。
 *
 * 两条铁律（照 DSH 的结论抄的）：
 * 1. `confine()` 的产物是**另一份 argv** —— 隔离只能在 spawn 之前施加，跑起来就补不回来了。
 * 2. `enforcement` 是后端**自报的事实**（full / partial / none），不是承诺；
 *    消费方必须按它决定放行还是拒绝，绝不能"没有隔离也照跑"。
 */

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface SandboxPolicy {
  mode: SandboxMode;
  /** 可写根。read-only 下忽略 */
  workspaceRoot: string;
  additionalWritableRoots?: string[];
}

/** full = 文件读写都被约束；partial = 只约束了部分（例如只挡写）；none = 没有隔离 */
export type Enforcement = 'full' | 'partial' | 'none';

export interface ConfineRequest {
  /** 待执行的完整 argv（含解释器那一段） */
  argv: string[];
  cwd: string;
  policy: SandboxPolicy;
}

export interface ConfineResult {
  argv: string[];
  enforcement: Enforcement;
  backend: string;
  /** 给人看的限制说明，例如"WSL 只能约束 cwd，不能阻止写 /mnt/c 其他位置" */
  notes?: string;
}

/** 后端提供哪种"世界"：host = 当前系统的 shell 语义；linux = 容器/WSL 里的 POSIX 语义 */
export type SandboxWorld = 'host' | 'linux';

export interface SandboxBackend {
  name: string;
  world: SandboxWorld;
  platform: NodeJS.Platform;
  available(env: SandboxEnvironment): Promise<{ available: boolean; reason?: string }>;
  confine(request: ConfineRequest): ConfineResult;
}

/** 把"能不能用"与"怎么执行"抽出来，测试时可以完全绕开子进程 */
export interface SandboxEnvironment {
  platform: NodeJS.Platform;
  commandExists(command: string): Promise<boolean>;
}

export function modeAllowsWrite(mode: SandboxMode): boolean {
  return mode !== 'read-only';
}
