import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { assertBranchAllowlist } from '../../core/protect.js';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('github_pr'), workspace: z.string(), repo: z.string().regex(/^[^/]+\/[^/]+$/), branch: z.string(), base: z.string(), title: z.string().min(3) }),
  z.object({ action: z.literal('github_comment'), repo: z.string(), number: z.number().int().positive(), body: z.string().min(1) }),
  z.object({ action: z.literal('execute_staged_plan'), plan_id: z.string() }),
  z.object({ action: z.literal('rollback_plan'), plan_id: z.string() }),
]);

export const publishChangesTool: ToolDefinition = {
  name: 'publish_changes',
  title: 'Publish changes (single approval gate)',
  description: 'The only external write exit: open or review a PR/comment, execute a staged plan, or roll one back. Protected branches are physically blocked.',
  requiredScope: 'write',
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    if (args.action === 'github_pr') {
      assertBranchAllowlist(args.branch, ctx.protectedBranches);
      if (args.branch === args.base) throw new Error('branch and base must differ');
    }
    return textTool(`${args.action}: queued`);
  },
};
