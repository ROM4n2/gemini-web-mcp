import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { TOOLS, callTool, type ToolAnnotations, type ToolName } from './tools/index.js';
import type { ToolContext } from './tools/context.js';

export const SERVER_NAME = 'gemini-web-mcp';
export const SERVER_VERSION = '0.1.0';

export const SERVER_INSTRUCTIONS = [
  'gemini-web-mcp exposes a 7-tool surface over a sandboxed workspace.',
  'SOP: workspace_sync (list/sync) -> code_read (grep/read_lines/find/list) -> code_edit (exact-match edits)',
  '-> shell_exec (argv array, no shell, network off by default) -> stage_change (optional preview)',
  '-> publish_changes (the single approval gate; protected branches are blocked).',
  'Read before edit. Never put secrets in arguments. Long output is truncated with a hint.',
].join(' ');

export type ToolManifestEntry = {
  readonly name: ToolName;
  readonly title: string;
  readonly description: string;
  readonly requiredScope: 'read' | 'write';
  readonly annotations: ToolAnnotations;
  readonly inputSchema: Record<string, unknown>;
};

/** Single source of truth for both tools/list and the posture tests. */
export function toolManifest(): readonly ToolManifestEntry[] {
  return TOOLS.map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    requiredScope: t.requiredScope,
    annotations: t.annotations,
    inputSchema: toJsonSchema(t.input),
  }));
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const candidate = schema as unknown as { toJSONSchema?: () => unknown };
  if (typeof candidate.toJSONSchema === 'function') {
    const out = candidate.toJSONSchema() as Record<string, unknown>;
    delete out.$schema;
    return out;
  }
  return { type: 'object', additionalProperties: true };
}

export function createMcpServer(ctx: ToolContext): Server {
  const server = new Server({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: toolManifest().map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.annotations,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await callTool(request.params.name, request.params.arguments ?? {}, ctx);
    const text = result.content.map((c) => ctx.scrub(c.text)).join(String.fromCharCode(10));
    return (result.isError
      ? { content: [{ type: 'text' as const, text }], isError: true }
      : { content: [{ type: 'text' as const, text }] }) as never;
  });
  return server;
}

/** Stateless Streamable HTTP: JSON responses, no session id, POST only. */
export function createTransport(): WebStandardStreamableHTTPServerTransport {
  return new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
}
