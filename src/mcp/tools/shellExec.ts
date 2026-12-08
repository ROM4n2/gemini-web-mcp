import { z } from 'zod';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { runCommand } from '../../core/execRunner.js';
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

const clip = (text: string, max = 4000): string => (text.length > max ? `${text.slice(0, max)}\n…[truncated to ${max} chars]` : text);

export const shellExecTool: ToolDefinition = {
  name: 'shell_exec',
  title: 'Run a bounded command',
  description: 'Run one argv command in the sandbox (synchronous within the wait budget, promoted to a background job on expiry). Network is off by default.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const db = jobs(ctx);
    if (args.mode === 'status') {
      const job = db.get(args.job_id);
      if (!job) return textTool(`unknown job: ${args.job_id}`, true);
      return textTool(`${job.id} ${job.status} exit=${job.exitCode ?? '-'} ${job.outputPath ?? ''}`.trim());
    }
    const wsRoot = resolveSafeWorkspacePath(args.workspace, '.', { workspacesRoot: ctx.workspacesRoot });
    const cwd = args.mode === 'sync' && args.cwd ? resolveSafeWorkspacePath(args.workspace, args.cwd, { workspacesRoot: ctx.workspacesRoot }) : wsRoot;
    const budget = args.mode === 'sync' ? args.wait_ms ?? 12_000 : 12_000;
    const id = `job-${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`;
    if (args.mode === 'background') db.create({ id, workspace: args.workspace, command: args.args.join(' ') });
    const result = await runCommand({ cwd, command: args.args, timeoutMs: budget }, ctx.env);
    const combined = `${result.stdout}${result.stderr}`;
    if (args.mode === 'sync' && !result.timedOut) {
      return textTool(`exit=${result.exitCode ?? '-'}${result.truncated ? ' [output truncated]' : ''}\n${clip(combined)}`, result.exitCode !== 0);
    }
    const artifactsDir = join(ctx.env.ARTIFACTS_DIR ?? './data/artifacts');
    mkdirSync(artifactsDir, { recursive: true });
    const outputPath = join(artifactsDir, `${id}.log`);
    writeFileSync(outputPath, combined, 'utf8');
    const created = db.get(id) ?? db.create({ id, workspace: args.workspace, command: args.args.join(' ') });
    const status = result.timedOut ? 'promoted' : result.exitCode === 0 ? 'succeeded' : 'failed';
    db.update(created.id, { status, exitCode: result.exitCode, outputPath });
    return textTool(`promoted ${created.id} (${status}); full output: ${outputPath}\n${clip(combined, 1500)}`);
  },
};
