import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';

const input = z.object({
  workspace: z.string(),
  mode: z.enum(['read_lines', 'search', 'find', 'list', 'git_diff']),
  path: z.string().optional(),
  pattern: z.string().optional(),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).refine((v) => v.mode !== 'search' || typeof v.pattern === 'string', { message: 'mode=search requires pattern', path: ['pattern'] });

export const codeReadTool: ToolDefinition = {
  name: 'code_read',
  title: 'Read code',
  description: 'Read files, search with ripgrep semantics, list directories, and show git diffs inside a workspace. Read-only.',
  requiredScope: 'read',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw) => {
    const args = raw as z.infer<typeof input>;
    return textTool(`${args.mode}: ${args.path ?? args.pattern ?? ''}`);
  },
};
