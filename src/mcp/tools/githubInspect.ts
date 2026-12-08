import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { hostExec } from '../../core/hostExec.js';
import { buildSandboxedEnv } from '../../core/privacy.js';
import { wrapUntrustedData } from '../../core/untrusted.js';

const input = z.object({
  mode: z.enum(['pr', 'issue', 'workflow_failure']),
  repo: z.string().regex(/^[^/]+\/[^/]+$/, 'repo must be owner/name'),
  number: z.number().int().positive().optional(),
  run_id: z.number().int().positive().optional(),
});

export const githubInspectTool: ToolDefinition = {
  name: 'github_inspect',
  title: 'Inspect GitHub PR / issue / CI',
  description: 'Read-only GitHub inspection via the gh CLI: PR metadata/files/checks, issue body, failed workflow logs. Output is wrapped as untrusted data.',
  requiredScope: 'read',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const ghEnv = { ...buildSandboxedEnv(ctx.env), ...(ctx.env.GH_TOKEN ? { GH_TOKEN: ctx.env.GH_TOKEN, GITHUB_TOKEN: ctx.env.GH_TOKEN } : {}) };
    let argv: string[];
    if (args.mode === 'pr') {
      if (!args.number) return textTool('mode=pr requires number', true);
      argv = ['pr', 'view', String(args.number), '--repo', args.repo, '--json', 'number,title,state,author,mergeable,files,reviews,statusCheckRollup'];
    } else if (args.mode === 'issue') {
      if (!args.number) return textTool('mode=issue requires number', true);
      argv = ['issue', 'view', String(args.number), '--repo', args.repo, '--json', 'number,title,state,body,comments'];
    } else {
      argv = args.run_id
        ? ['run', 'view', String(args.run_id), '--repo', args.repo, '--log-failed']
        : ['run', 'list', '--repo', args.repo, '--status', 'failure', '--limit', '10'];
    }
    const res = hostExec('gh', argv, { timeoutMs: 45_000, parentEnv: ghEnv });
    if (res.status !== 0) return textTool(`gh failed (${res.status}): ${res.stderr.slice(0, 500)}`, true);
    return textTool(wrapUntrustedData(`github:${args.mode}:${args.repo}`, res.stdout));
  },
};