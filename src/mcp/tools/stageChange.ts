import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { openPlanStore, type PlanStore } from '../../core/plans.js';

const input = z.object({
  workspace: z.string(),
  branch: z.string().min(1),
  summary: z.string().min(3),
  payload: z.object({ edits: z.array(z.object({ path: z.string(), hunks: z.array(z.object({ search: z.string(), replace: z.string() })).min(1) })).min(1) }),
});

let store: PlanStore | undefined;
export function plans(ctx: { env: Record<string, string | undefined> }): PlanStore {
  if (!store) store = openPlanStore(ctx.env.DATABASE_PATH ?? join(ctx.env.DATA_DIR ?? './data', 'gateway.db'));
  return store;
}

export const stageChangeTool: ToolDefinition = {
  name: 'stage_change',
  title: 'Stage a change plan',
  description: 'Persist a concrete edit plan for 15 minutes; publish_changes executes or rolls it back. Performs zero file writes.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const id = `plan-${randomUUID().slice(0, 8)}`;
    const plan = plans(ctx).create({ id, workspace: args.workspace, branch: args.branch, summary: args.summary, payloadJson: JSON.stringify(args.payload), ttlMs: 900_000 });
    return textTool(`staged ${plan.id} for workspace ${plan.workspace} (ttl 900s): ${plan.summary}`);
  },
};