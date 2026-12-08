import { z } from 'zod';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { runCommand } from '../../core/execRunner.js';
import { buildSandboxedEnv } from '../../core/privacy.js';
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

const clip = (text: string, max = 4000): string => (text.length > max ? `${text.slice(0, max)}\n…[truncated]` : text);

const WRAPPER = [
  "const{spawn}=require('child_process');const fs=require('fs');",
  "const[out,done,cwd,...cmd]=process.argv.slice(1);",
  "const fd=fs.openSync(out,'a');",
  "const env=JSON.parse(process.env.GWM_ENV||'{}');",
  "const c=spawn(cmd[0],cmd.slice(1),{cwd,stdio:['ignore',fd,fd],env});",
  "c.on('exit',code=>{try{fs.writeFileSync(done,String(code??''))}catch{};process.exit(0)});",
].join('');

/** Launch a detached command that keeps running after the request returns. */
function launchDetached(id: string, cwd: string, argv: readonly string[], artifactsDir: string, env: Record<string, string | undefined>): { outputPath: string; donePath: string } {
  mkdirSync(artifactsDir, { recursive: true });
  const outputPath = join(artifactsDir, `${id}.log`);
  const donePath = `${outputPath}.done`;
  const child = spawn(process.execPath, ['-e', WRAPPER, outputPath, donePath, cwd, ...argv], {
    detached: true,
    stdio: 'ignore',
    env: { ...buildSandboxedEnv(env), GWM_ENV: JSON.stringify(buildSandboxedEnv(env)) },
    windowsHide: true,
  });
  child.unref();
  return { outputPath, donePath };
}

export const shellExecTool: ToolDefinition = {
  name: 'shell_exec',
  title: 'Run a bounded command',
  description: 'Run one argv command (no shell). Synchronous within the wait budget; on expiry the command is promoted to a detached background job. Network is off unless allow_network and bwrap are available.',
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
        const done = `${job.outputPath}.done`;
        if (existsSync(done)) {
          const code = readFileSync(done, 'utf8').trim();
          const status = code === '0' ? 'succeeded' : 'failed';
          db.update(job.id, { status, exitCode: Number(code) });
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
      const { outputPath } = launchDetached(id, cwd, args.args, artifactsDir, ctx.env);
      db.create({ id, workspace: args.workspace, command: args.args.join(' ') });
      db.update(id, { status: 'running', outputPath });
      return textTool(`started ${id} (background): ${args.objective}`);
    }
    const result = await runCommand({ cwd, command: args.args, timeoutMs: args.wait_ms ?? 12_000, allowNetwork: args.allow_network === true }, ctx.env);
    const combined = ctx.scrub(`${result.stdout}${result.stderr}`);
    const sandboxNote = result.sandbox === 'none' ? '\n[sandbox: none — bwrap unavailable on this host; command ran with a scrubbed env only]' : '';
    if (!result.timedOut) {
      return textTool(`exit=${result.exitCode ?? '-'}${result.truncated ? ' [output truncated]' : ''}${sandboxNote}\n${clip(combined)}`, result.exitCode !== 0);
    }
    const { outputPath } = launchDetached(id, cwd, args.args, artifactsDir, ctx.env);
    db.create({ id, workspace: args.workspace, command: args.args.join(' ') });
    db.update(id, { status: 'promoted', outputPath });
    return textTool(`promoted ${id} to background (continues running); output: ${outputPath}${sandboxNote}\n${clip(combined, 1200)}`);
  },
};
