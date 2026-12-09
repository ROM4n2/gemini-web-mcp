import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createMcpServer, createTransport } from './mcp/server.js';
import { createContext } from './mcp/tools/context.js';

/**
 * 本机执行器（runner）：不经公网、不做 OAuth，只接受来自 VPS 网关（SSH 反向隧道）的已认证请求。
 * 所有工具在运行它的机器上执行，读取的根目录由 WORKSPACES_DIR 决定。
 */
const workspacesRoot = process.env.WORKSPACES_DIR ?? process.cwd();
const port = Number(process.env.PORT ?? 9000);
const host = process.env.HOST ?? '127.0.0.1';
const ctx = createContext({
  env: process.env as Record<string, string | undefined>,
  workspacesRoot,
  protectedBranches: ['main', 'master', 'trunk'],
});

const app = new Hono();
app.get('/healthz', (c) => c.json({ status: 'ok', role: 'runner', root: workspacesRoot }));
app.post('/mcp', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const server = createMcpServer(ctx);
  const transport = createTransport();
  await server.connect(transport);
  return transport.handleRequest(c.req.raw, { parsedBody: body });
});
app.get('/mcp', () => new Response('', { status: 405 }));

serve({ fetch: app.fetch, port, hostname: host }, (info) => {
  console.log(`[runner] ${new Date().toISOString()} listening on ${host}:${info.port}, workspaces root = ${workspacesRoot}`);
});
