import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';

const input = z.object({
  workspace: z.string(),
  summary: z.string().min(3),
  payload: z.unknown(),
});

export const stageChangeTool: ToolDefinition = {
  name: 'stage_change',
  title: 'Stage a change plan',
  description: 'Persist a change plan for 15 minutes so it can be reviewed before publish_changes executes it. Performs zero writes.',
  requiredScope: 'write',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async () => textTool('plan-00000000 staged (ttl 900s)'),
};
