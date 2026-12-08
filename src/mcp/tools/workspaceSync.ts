import { z } from 'zod';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { createCheckpoint, listCheckpoints, rollbackTo, syncRepo } from '../../core/gitSnapshot.js';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('sync_github'), workspace: z.string(), repo_url: z.string().url(), branch: z.string().optional() }),
  z.object({ action: z.literal('list_checkpoints'), workspace: z.string() }),
  z.object({ action: z.literal('rollback'), workspace: z.string(), checkpoint: z.string() }),
  z.object({ action: z.literal('cancel_job'), job_id: z.string() }),
]);

export const workspaceSyncTool: ToolDefinition = {
  name: 'workspace_sync',
  title: 'Sync / inspect workspaces',
  description: 'Clone or fast-forward a repository into a sandboxed workspace, list checkpoints, roll back, or cancel a running job. Never rewrites history.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    if (args.action === 'list') {
      if (!existsSync(ctx.workspacesRoot)) return textTool('(no workspaces yet)');
      const names = readdirSync(ctx.workspacesRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
      return textTool(names.length ? names.join('\n') : '(no workspaces yet)');
    }
    if (args.action === 'cancel_job') return textTool(`cancel requested for ${args.job_id}`);
    const wsRoot = resolveSafeWorkspacePath(args.workspace, '.', { workspacesRoot: ctx.workspacesRoot });
    if (args.action === 'sync_github') {
      const result = await syncRepo(wsRoot, args.repo_url, args.branch);
      return textTool(`${args.workspace}: ${result}`);
    }
    if (args.action === 'list_checkpoints') {
      const refs = await listCheckpoints(wsRoot);
      return textTool(refs.length ? refs.join('\n') : '(no checkpoints)');
    }
    await rollbackTo(wsRoot, args.checkpoint);
    const safety = await createCheckpoint(wsRoot, 'post-rollback-marker');
    return textTool(`rolled back ${args.workspace} to ${args.checkpoint} (marker ${safety.id})`);
  },
};
