import { z } from 'zod';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { buildSandboxedEnv } from '../../core/privacy.js';
import { bwrapAvailable, runCommand, CREATE_NO_WINDOW } from '../../core/execRunner.js';
import { openJobStore, type JobStore } from '../../core/jobs.js';

const input = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('sync'), workspace: z.string(), args: z.array(z.string()).min(1), cwd: z.string().optional(), wait_ms: z.number().int().min(500).max(15_000).optional(), allow_network: z.boolean().optional() }),
  z.object({ mode: z.literal('background'), workspace: z.string(), args: z.array(z.string()).min(1), objective: z.string().min(3) }),
  z.object({ mode: z.literal('status'), job_id: z.string() }),
]);

let store: JobStore | undefined;
function jobs(ctx: { env: Record<string, string | undefined> }): JobStore {
  if (!store) store = openJobStore(ctx.env.DATABASE_PATH ?? join(ctx.env.DATA_DIR ?? './data', 'gateway.db'));
  return store;
}

const WRAPPER = [
  "const{spawn}=require('child_process');const fs=require('fs');",
  "const[out,done,specJson]=process.argv.slice(1);",
  "const spec=JSON.parse(specJson);",
  "const fd=fs.openSync(out,'a');",
  "const c=spawn(spec.argv[0],spec.argv.slice(1),{cwd:spec.cwd,stdio:['ignore',fd,fd],env:spec.env});",
  "c.on('exit',code=>{try{fs.writeFileSync(done,String(code??''))}catch{};process.exit(0)});",
].join('');

/** Wrap argv in bwrap when available; strict mode refuses to run uncovered. */
function sandboxWrap(cwd: string, argv: readonly string[], allowNetwork: boolean): { argv: string[]; sandbox: 'bwrap' | 'none' } {
  const strict = process.env.SANDBOX_STRICT_ISOLATION === 'true';
  if (!bwrapAvailable()) {
    if (strict) throw new Error('sandbox unavailable: bwrap not installed and SANDBOX_STRICT_ISOLATION=true (fail-closed)');
    return { argv: [...argv], sandbox: 'none' };
  }
  return {
    argv: ['bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--tmpfs', '/data', '--bind', cwd, cwd, '--chdir', cwd, ...(allowNetwork ? [] : ['--unshare-net']), '--', ...argv],
    sandbox: 'bwrap',
  };
}

function launch(id: string, cwd: string, argv: readonly string[], artifactsDir: string, env: Record<string, string | undefined>, allowNetwork: boolean): { outputPath: string; donePath: string; sandbox: 'bwrap' | 'none' } {
  mkdirSync(artifactsDir, { recursive: true });
  const outputPath = join(artifactsDir, `${id}.log`);
  const donePath = `${outputPath}.done`;
  const wrapped = sandboxWrap(cwd, argv, allowNetwork);
  const spec = JSON.stringify({ argv: wrapped.argv, cwd, env: buildSandboxedEnv(env) });
  const child = spawn(process.execPath, ['-e', WRAPPER, outputPath, donePath, spec], { detached: true, stdio: 'ignore', windowsHide: true, creationFlags: CREATE_NO_WINDOW } as never);
  child.unref();
  return { outputPath, donePath, sandbox: wrapped.sandbox };
}

const readDone = (donePath: string): number | undefined => {
  if (!existsSync(donePath)) return undefined;
  const raw = readFileSync(donePath, 'utf8').trim();
  return raw === '' ? NaN : Number(raw);
};

const clip = (text: string, max = 4000): string => (text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text);

export const shellExecTool: ToolDefinition = {
  name: 'shell_exec',
  title: 'Run a bounded command',
  description: 'Run one argv command (no shell). The command always starts as a detached process inside the sandbox wrapper; sync mode polls up to wait_ms then hands back the job id while the process keeps running. Network is off unless allow_network and bwrap are available.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const db = jobs(ctx);
    const artifactsDir = ctx.env.ARTIFACTS_DIR ?? './data/artifacts';
    if (args.mode === 'status') {
      const job = db.get(args.job_id);
      if (!job) return textTool(`unknown job: ${args.job_id}`, true);
      if (job.outputPath) {
        const code = readDone(`${job.outputPath}.done`);
        if (code !== undefined && !Number.isNaN(code)) {
          const status = code === 0 ? 'succeeded' : 'failed';
          if (job.status !== status) db.update(job.id, { status, exitCode: code });
          return textTool(`${job.id} ${status} exit=${code}; output: ${job.outputPath}`);
        }
        return textTool(`${job.id} running; output: ${job.outputPath}`);
      }
      return textTool(`${job.id} ${job.status} exit=${job.exitCode ?? '-'}`);
    }
    const wsRoot = resolveSafeWorkspacePath(args.workspace, '.', { workspacesRoot: ctx.workspacesRoot });
    const cwd = args.mode === 'sync' && args.cwd ? resolveSafeWorkspacePath(args.workspace, args.cwd, { workspacesRoot: ctx.workspacesRoot }) : wsRoot;
    const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    if (args.mode === 'background') {
      const launched = launch(id, cwd, args.args, artifactsDir, ctx.env, false);
      db.create({ id, workspace: args.workspace, command: args.args.join(' ') });
      db.update(id, { status: 'running', outputPath: launched.outputPath });
      const note = launched.sandbox === 'none' ? ' [sandbox: none — bwrap unavailable; env scrubbed only]' : '';
      return textTool(`started ${id} (background)${note}: ${args.objective}`);
    }
    // sync: one direct child process, no console window, no wrapper script
    const result = await runCommand({ cwd, command: args.args, timeoutMs: args.wait_ms ?? 12_000, allowNetwork: args.allow_network === true }, ctx.env);
    const output = ctx.scrub(`${result.stdout}${result.stderr}`);
    const note = result.sandbox === 'none' ? ' [sandbox: none — bwrap unavailable; env scrubbed only]' : '';
    const tail = `${result.truncated ? ' [output truncated]' : ''}`;
    return textTool(
      result.timedOut
        ? `timed out after ${args.wait_ms ?? 12_000}ms (process killed; use background mode for long work)${note}\n${clip(output, 1500)}`
        : `exit=${result.exitCode ?? '-'}${tail}${note}\n${clip(output)}`,
      result.timedOut || result.exitCode !== 0,
    );
  },
};