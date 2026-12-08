import { spawnSync } from 'node:child_process';
import { buildSandboxedEnv } from './privacy.js';

export type RawResult = {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

const HOST_MAX_BUFFER = 8 * 1024 * 1024;

/**
 * Host-side plumbing (ripgrep / find / git plumbing) proving the model's own host capability.
 * Deliberately separate from the sandboxed workspace_exec: argv only, no shell, scrubbed env,
 * bounded buffer, hard timeout.
 */
export function hostExec(command: string, args: readonly string[], options: {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly parentEnv?: Record<string, string | undefined>;
  readonly extraEnv?: Record<string, string>;
} = {}): RawResult {
  const base = {
    cwd: options.cwd,
    env: { ...buildSandboxedEnv(options.parentEnv ?? process.env), ...(options.extraEnv ?? {}) },
    encoding: 'utf8' as const,
    shell: false,
    windowsHide: true,
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: HOST_MAX_BUFFER,
  };
  const result = spawnSync(command, [...args], base);
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? result.error?.message ?? '',
  };
}

export function hasCommand(command: string): boolean {
  const probe = process.platform === 'win32' ? 'where.exe' : 'which';
  return hostExec(probe, [command], { timeoutMs: 5_000 }).status === 0;
}