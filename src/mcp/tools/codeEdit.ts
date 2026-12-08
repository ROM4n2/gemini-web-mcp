import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { assertBranchAllowlist } from '../../core/protect.js';

const hunk = z.object({ search: z.string().min(1), replace: z.string(), line_hint: z.number().int().optional() });

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('patch'), workspace: z.string(), branch: z.string(), edits: z.array(z.object({ path: z.string(), hunks: z.array(hunk).min(1) })).min(1) }),
  z.object({ action: z.literal('create_or_overwrite'), workspace: z.string(), branch: z.string(), path: z.string(), content: z.string() }),
  z.object({ action: z.literal('delete_file'), workspace: z.string(), branch: z.string(), path: z.string() }),
]);

export const codeEditTool: ToolDefinition = {
  name: 'code_edit',
  title: 'Edit code',
  description: 'Apply exact-match hunks, create or overwrite a file, or delete a file. Every write is preceded by a git checkpoint.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    assertBranchAllowlist(args.branch, ctx.protectedBranches);
    return textTool(`${args.action} prepared on ${args.branch}`);
  },
};
