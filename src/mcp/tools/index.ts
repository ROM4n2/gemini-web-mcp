import { z } from 'zod';
import type { ToolContext } from './context.js';
import { workspaceSyncTool } from './workspaceSync.js';
import { codeReadTool } from './codeRead.js';
import { codeEditTool } from './codeEdit.js';
import { shellExecTool } from './shellExec.js';
import { githubInspectTool } from './githubInspect.js';
import { stageChangeTool } from './stageChange.js';
import { publishChangesTool } from './publishChanges.js';

export const TOOL_NAMES = [
  'workspace_sync',
  'code_read',
  'code_edit',
  'shell_exec',
  'github_inspect',
  'stage_change',
  'publish_changes',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolAnnotations = {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly openWorldHint: boolean;
};

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type ToolDefinition = {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly requiredScope: 'read' | 'write';
  readonly annotations: ToolAnnotations;
  readonly input: z.ZodType;
  readonly handler: (args: unknown, ctx: ToolContext) => Promise<ToolResult>;
};

export const TOOLS: readonly ToolDefinition[] = [
  workspaceSyncTool,
  codeReadTool,
  codeEditTool,
  shellExecTool,
  githubInspectTool,
  stageChangeTool,
  publishChangesTool,
];

export function listTools(): readonly ToolDefinition[] {
  return TOOLS;
}

export function textTool(content: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text: content }], isError: true } : { content: [{ type: 'text', text: content }] };
}

export async function callTool(name: string, args: unknown, ctx: ToolContext): Promise<ToolResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return textTool(`unknown tool '${name}'; available: ${TOOL_NAMES.join(', ')}`, true);
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) {
    const issuePath = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ');
    return textTool(`invalid arguments for ${name}: ${issuePath}: ${parsed.error.issues[0]?.message ?? ''}`, true);
  }
  try {
    return await tool.handler(parsed.data, ctx);
  } catch (err) {
    return textTool(`${name} failed: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}
