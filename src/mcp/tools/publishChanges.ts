import { z } from 'zod';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { assertBranchAllowlist, scanDiffForSecrets } from '../../core/protect.js';
import { git } from '../../core/execRunner.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { applyEdits } from '../../core/applyEdits.js';
import { createCheckpoint, rollbackTo } from '../../core/gitSnapshot.js';
import { hostExec } from '../../core/hostExec.js';
import { buildSandboxedEnv } from '../../core/privacy.js';
import { plans } from './stageChange.js';

const input = z.discriminatedUnion('action', [
  z.object({ action: z.literal('github_pr'), repo: z.string().regex(/^[^/]+\/[^/]+$/), branch: z.string(), base: z.string(), title: z.string().min(3), body: z.string().optional(), workspace: z.string().optional() }),
  z.object({ action: z.literal('github_comment'), repo: z.string().regex(/^[^/]+\/[^/]+$/), number: z.number().int().positive(), body: z.string().min(1) }),
  z.object({ action: z.literal('execute_staged_plan'), plan_id: z.string() }),
  z.object({ action: z.literal('rollback_plan'), plan_id: z.string() }),
]);

export const publishChangesTool: ToolDefinition = {
  name: 'publish_changes',
  title: 'Publish changes (single approval gate)',
  description: 'The only external write exit: open a PR, comment, execute a staged edit plan, or roll one back. Protected branches are physically blocked.',
  requiredScope: 'write',
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const ghEnv = { ...buildSandboxedEnv(ctx.env), ...(ctx.env.GH_TOKEN ? { GH_TOKEN: ctx.env.GH_TOKEN, GITHUB_TOKEN: ctx.env.GH_TOKEN } : {}) };
    if (args.action === 'github_pr') {
      assertBranchAllowlist(args.branch, ctx.protectedBranches);
      if (args.branch === args.base) return textTool('branch and base must differ', true);
      if (args.workspace) {
        const ws = resolveSafeWorkspacePath(args.workspace, '.', { workspacesRoot: ctx.workspacesRoot });
        const diff = await git(ws, ['diff', `${args.base}...${args.branch}`]);
        scanDiffForSecrets(diff.stdout);
      }
      const res = hostExec('gh', ['pr', 'create', '--repo', args.repo, '--head', args.branch, '--base', args.base, '--title', args.title, '--body', args.body ?? args.title, '--draft'], { timeoutMs: 60_000, parentEnv: ghEnv });
      return res.status === 0 ? textTool(`PR created: ${res.stdout.trim()}`) : textTool(`gh pr create failed: ${res.stderr.slice(0, 400)}`, true);
    }
    if (args.action === 'github_comment') {
      const res = hostExec('gh', ['api', '-X', 'POST', `repos/${args.repo}/issues/${args.number}/comments`, '-f', `body=${args.body}`], { timeoutMs: 45_000, parentEnv: ghEnv });
      return res.status === 0 ? textTool('comment posted') : textTool(`gh api failed: ${res.stderr.slice(0, 400)}`, true);
    }
    const store = plans(ctx);
    const plan = store.get(args.plan_id);
    if (!plan) return textTool(`unknown plan: ${args.plan_id}`, true);
    if (args.action === 'rollback_plan') {
      if (!plan.checkpointId) return textTool('plan has no checkpoint to roll back to', true);
      await rollbackTo(resolveSafeWorkspacePath(plan.workspace, '.', { workspacesRoot: ctx.workspacesRoot }), plan.checkpointId);
      store.setStatus(plan.id, 'rolled_back');
      return textTool(`rolled back ${plan.id} to ${plan.checkpointId}`);
    }
    if (plan.status !== 'staged') return textTool(`plan ${plan.id} is ${plan.status}, not staged`, true);
    if (plan.expiresAt < Date.now()) {
      store.setStatus(plan.id, 'expired');
      return textTool(`plan ${plan.id} expired at ${new Date(plan.expiresAt).toISOString()}`, true);
    }
    assertBranchAllowlist(plan.branch, ctx.protectedBranches);
    const wsRoot = resolveSafeWorkspacePath(plan.workspace, '.', { workspacesRoot: ctx.workspacesRoot });
    if (existsSync(join(wsRoot, '.git'))) {
      const head = (await git(wsRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
      if (head && head !== plan.branch) return textTool(`branch mismatch: HEAD is '${head}', plan targets '${plan.branch}'`, true);
    }
    const payload = JSON.parse(plan.payloadJson) as { edits: Array<{ path: string; hunks: Array<{ search: string; replace: string }> }> };
    const checkpoint = existsSync(join(wsRoot, '.git')) ? await createCheckpoint(wsRoot, `plan-${plan.id}`) : undefined;
    let applied = 0;
    for (const edit of payload.edits) {
      const target = resolveSafeWorkspacePath(plan.workspace, edit.path, { workspacesRoot: ctx.workspacesRoot });
      applyEdits(target, edit.hunks.map((h) => ({ oldText: h.search, newText: h.replace })));
      applied += 1;
    }
    store.setStatus(plan.id, 'executed', checkpoint?.id);
    return textTool(`executed ${plan.id}: ${applied} file(s)${checkpoint ? `, checkpoint ${checkpoint.id}` : ''}`);
  },
};