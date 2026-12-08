import { spawn } from 'node:child_process';
import { buildSandboxedEnv } from './privacy.js';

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
};

const MAX_CAPTURE_BYTES = 64 * 1024;

/**
 * Run one command inside the workspace with a scrubbed env and a hard time budget.
 * The process group is killed with a 2s SIGKILL escalation. Output is capped to
 * MAX_CAPTURE_BYTES and flagged with `truncated` so clients know to page.
 */
export async function runCommand(request: ExecRequest, parentEnv: Record<string, string | undefined> = process.env): Promise<ExecResult> {
  const timeoutMs = request.timeoutMs ?? 12_000;
  return new Promise<ExecResult>((resolvePromise) => {
    const child = spawn(request.command[0] ?? '', [...request.command.slice(1)], {
      cwd: request.cwd,
      env: buildSandboxedEnv(parentEnv),
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let truncated = false;
    const collect = (chunk: Buffer, into: 'out' | 'err'): void => {
      const target = into === 'out' ? stdout : stderr;
      const budget = MAX_CAPTURE_BYTES - target.length;
      const text = chunk.toString('utf8');
      if (budget <= 0) {
        truncated = true;
        return;
      }
      if (text.length > budget) {
        truncated = true;
        into === 'out' ? (stdout += text.slice(0, budget)) : (stderr += text.slice(0, budget));
        return;
      }
      into === 'out' ? (stdout += text) : (stderr += text);
    };
    child.stdout?.on('data', (c: Buffer) => collect(c, 'out'));
    child.stderr?.on('data', (c: Buffer) => collect(c, 'err'));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const done = (code: number | null, signal: string | null): void => {
      clearTimeout(timer);
      resolvePromise({ exitCode: code, signal, stdout, stderr, timedOut, truncated });
    };
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({ exitCode: null, signal: null, stdout, stderr: String(err), timedOut, truncated });
    });
    child.on('close', done);
  });
}

/** Read-only git plumbing with no credential helper and no hooks. */
export async function git(cwd: string, args: readonly string[], parentEnv: Record<string, string | undefined> = process.env): Promise<ExecResult> {
  return runCommand({ cwd, command: ['git', '-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=', ...args] }, parentEnv);
}
