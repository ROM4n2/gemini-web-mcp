import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';

const input = z.object({
  mode: z.enum(['pr', 'issue', 'workflow_failure']),
  repo: z.string().regex(/^[^/]+\/[^/]+$/, 'repo must be owner/name'),
  number: z.number().int().positive().optional(),
  run_id: z.number().int().positive().optional(),
});

export const githubInspectTool: ToolDefinition = {
  name: 'github_inspect',
  title: 'Inspect GitHub PR / issue / CI',
  description: 'Read-only GitHub inspection: PR metadata, files, diffs, checks, failed workflow logs.',
  requiredScope: 'read',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  input,
  handler: async (raw) => {
    const args = raw as z.infer<typeof input>;
    return textTool(`${args.mode} on ${args.repo}`);
  },
};
