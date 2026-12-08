import { z } from 'zod';
import { existsSync, rmSync } from 'node:fs';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { assertBranchAllowlist } from '../../core/protect.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { applyEdits, applyWrite } from '../../core/applyEdits.js';
import { createCheckpoint } from '../../core/gitSnapshot.js';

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
    const opts = { workspacesRoot: ctx.workspacesRoot };
    const wsRoot = resolveSafeWorkspacePath(args.workspace, '.', opts);
    const hasGit = existsSync(`${wsRoot}/.git`);
    const checkpoint = hasGit ? await createCheckpoint(wsRoot, `before-${args.action}`) : undefined;
    if (args.action === 'patch') {
      let touched = 0;
      for (const edit of args.edits) {
        const target = resolveSafeWorkspacePath(args.workspace, edit.path, opts);
        applyEdits(target, edit.hunks.map((h) => ({ oldText: h.search, newText: h.replace })));
        touched += 1;
      }
      return textTool(`patched ${touched} file(s)${checkpoint ? ` (checkpoint ${checkpoint.id})` : ''}`);
    }
    if (args.action === 'create_or_overwrite') {
      const target = resolveSafeWorkspacePath(args.workspace, args.path, opts);
      applyWrite(target, args.content);
      return textTool(`wrote ${args.path}${checkpoint ? ` (checkpoint ${checkpoint.id})` : ''}`);
    }
    const target = resolveSafeWorkspacePath(args.workspace, args.path, opts);
    if (!existsSync(target)) return textTool(`no such file: ${args.path}`, true);
    rmSync(target, { force: true });
    return textTool(`deleted ${args.path}${checkpoint ? ` (checkpoint ${checkpoint.id})` : ''}`);
  },
};
