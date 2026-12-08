import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';

const input = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('sync'), workspace: z.string(), args: z.array(z.string()).min(1), cwd: z.string().optional(), wait_ms: z.number().int().min(500).max(15_000).optional(), allow_network: z.boolean().optional() }),
  z.object({ mode: z.literal('background'), workspace: z.string(), args: z.array(z.string()).min(1), objective: z.string().min(3) }),
  z.object({ mode: z.literal('status'), job_id: z.string() }),
]);

export const shellExecTool: ToolDefinition = {
  name: 'shell_exec',
  title: 'Run a bounded command',
  description: 'Run one command in the sandbox (synchronous within the wait budget, promoted to a background job on expiry). Network is off by default.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw) => {
    const args = raw as z.infer<typeof input>;
    if (args.mode === 'status') return textTool(`job ${args.job_id}: unknown`);
    return textTool(`${args.mode}: ${args.args.join(' ')}`);
  },
};
