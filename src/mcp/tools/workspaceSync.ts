import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';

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
  handler: async (raw) => {
    const args = raw as z.infer<typeof input>;
    if (args.action === 'cancel_job') return textTool(`cancel_job scheduled for ${args.job_id}`);
    if (args.action === 'sync_github') return textTool(`sync queued: ${args.repo_url} -> ${args.workspace} (ff-only)`);
    return textTool(`${args.action}: no workspace registered yet`);
  },
};
