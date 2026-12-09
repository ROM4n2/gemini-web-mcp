import { spawn } from 'node:child_process';
import { buildSandboxedEnv } from './privacy.js';
import { existsSync } from 'node:fs';
import { hostExec, hasCommand } from './hostExec.js';

export type ExecRequest = {
  readonly cwd: string;
  readonly command: readonly string[];
  readonly timeoutMs?: number;
  readonly allowNetwork?: boolean;
};

export type ExecResult = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  readonly sandbox: 'bwrap' | 'none';
};

const MAX_CAPTURE_BYTES = 64 * 1024;
/** Windows: never pop a console window for child processes. */
export const CREATE_NO_WINDOW = process.platform === 'win32' ? 0x08000000 : 0;

export function bwrapAvailable(): boolean {
  if (process.env.GWM_DISABLE_SANDBOX === '1') return false;
  return process.platform === 'linux' && hasCommand('bwrap');
}

/** Single source of truth for bwrap argv (read-only host, writable workspace, /data hidden, net off). */
export function sandboxArgv(cwd: string, argv: readonly string[], allowNetwork: boolean): { argv: string[]; sandbox: 'bwrap' | 'none' } {
  const strict = process.env.SANDBOX_STRICT_ISOLATION === 'true'
    || (process.env.NODE_ENV === 'production' && process.env.SANDBOX_STRICT_ISOLATION !== 'false');
  if (!bwrapAvailable()) {
    if (strict) throw new Error('sandbox unavailable: bwrap missing or unusable and strict isolation is enabled (fail-closed)');
    return { argv: [...argv], sandbox: 'none' };
  }
  const roDirs = ['usr', 'bin', 'sbin', 'lib', 'lib64', 'etc', 'opt'];
  const ro: string[] = [];
  for (const dir of roDirs) if (existsSync(`/${dir}`)) ro.push('--ro-bind', `/${dir}`, `/${dir}`);
  const hide: string[] = [];
  for (const dir of ['data', 'root', 'home']) if (existsSync(`/${dir}`) && !cwd.startsWith(`/${dir}/`)) hide.push('--tmpfs', `/${dir}`);
  return {
    // --unshare-user：容器内没有真正的 root，必须自建用户命名空间来映射 uid
    argv: ['bwrap', '--die-with-parent', '--unshare-user', '--tmpfs', '/', ...ro, '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', ...hide, '--bind', cwd, cwd, '--chdir', cwd, ...(allowNetwork ? [] : ['--unshare-net']), '--', ...argv],
    sandbox: 'bwrap',
  };
}

/** Run one command with a scrubbed env, hard time budget, SIGTERM then SIGKILL after 2s. */
export async function runCommand(request: ExecRequest, parentEnv: Record<string, string | undefined> = process.env): Promise<ExecResult> {
  const timeoutMs = request.timeoutMs ?? 12_000;
  const { argv, sandbox } = sandboxArgv(request.cwd, request.command, request.allowNetwork === true);
  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(argv[0] ?? '', argv.slice(1), {
      cwd: request.cwd,
      env: buildSandboxedEnv(parentEnv),
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(process.platform === 'win32' ? { windowsHide: true, detached: false, creationFlags: CREATE_NO_WINDOW } : {}),
    } as never);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    const collect = (chunk: Buffer, into: 'out' | 'err'): void => {
      const current = into === 'out' ? stdout : stderr;
      const budget = MAX_CAPTURE_BYTES - current.length;
      const text = chunk.toString('utf8');
      if (budget <= 0) { truncated = true; return; }
      if (text.length > budget) {
        truncated = true;
        if (into === 'out') stdout += text.slice(0, budget); else stderr += text.slice(0, budget);
        return;
      }
      if (into === 'out') stdout += text; else stderr += text;
    };
    child.stdout?.on('data', (c: Buffer) => collect(c, 'out'));
    child.stderr?.on('data', (c: Buffer) => collect(c, 'err'));
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* already gone */ } }, 2_000);
    }, timeoutMs);
    const done = (code: number | null, signal: string | null): void => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({ exitCode: code, signal, stdout, stderr, timedOut, truncated, sandbox });
    };
    child.on('error', (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolvePromise({ exitCode: null, signal: null, stdout, stderr: String(err), timedOut, truncated, sandbox });
    });
    child.on('close', done);
  });
}

export async function git(cwd: string, args: readonly string[], parentEnv: Record<string, string | undefined> = process.env): Promise<ExecResult> {
  return runCommand({ cwd, command: ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', ...args], timeoutMs: 60_000 }, parentEnv);
}

export { hostExec };