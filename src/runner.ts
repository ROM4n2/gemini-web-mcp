import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { createMcpServer, createTransport } from './mcp/server.js';
import { createContext } from './mcp/tools/context.js';
import { createAuditLog, summarizeArgs, type AuditLog } from './core/auditLog.js';

/**
 * 本机执行器（runner）：不经公网、不做 OAuth，只接受来自 VPS 网关（SSH 反向隧道 + socat 中继）的已认证请求。
 * 认证：共享密钥头 x-gwm-runner-secret（timing-safe 比较）。
 * 审计：tools/call 追加 JSONL 到 DATA_DIR/audit.jsonl，按保留策略自动清理最旧记录。
 */
export const SECRET_HEADER = 'x-gwm-runner-secret';

export type RunnerOptions = {
  readonly env: Record<string, string | undefined>;
  readonly workspacesRoot: string;
  readonly host: string;
  readonly port: number;
  readonly secret?: string;
  readonly audit?: AuditLog;
};

const secretMatches = (provided: string, expected: string): boolean => {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

export function createRunnerApp(opts: RunnerOptions): Hono {
  const app = new Hono();
  const ctx = createContext({ env: opts.env, workspacesRoot: opts.workspacesRoot, protectedBranches: ['main', 'master', 'trunk'] });

  app.use('*', async (c, next) => {
    if (c.req.path === '/healthz') return next();
    if (opts.secret) {
      const provided = c.req.header(SECRET_HEADER) ?? '';
      if (!secretMatches(provided, opts.secret)) return c.json({ error: 'unauthorized' }, 401);
    }
    return next();
  });

  app.get('/healthz', (c) => c.json({ status: 'ok', role: 'runner', root: opts.workspacesRoot, auth: Boolean(opts.secret) }));
  app.get('/mcp', () => new Response('', { status: 405 }));

  app.post('/mcp', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const startedAt = Date.now();
    const server = createMcpServer(ctx);
    const transport = createTransport();
    await server.connect(transport);
    const response = await transport.handleRequest(c.req.raw, { parsedBody: body });
    if (opts.audit && body.method === 'tools/call') {
      const params = (body.params ?? {}) as { name?: string; arguments?: unknown };
      opts.audit.append({
        at: new Date().toISOString(),
        tool: String(params.name ?? 'unknown'),
        args: summarizeArgs(params.arguments),
        ms: Date.now() - startedAt,
        ok: response.status < 400,
      });
    }
    return response;
  });

  return app;
}

function buildAudit(env: Record<string, string | undefined>): AuditLog | undefined {
  if ((env.RUNNER_AUDIT ?? '').toLowerCase() === 'off') return undefined;
  const file = env.RUNNER_AUDIT_FILE ?? join(env.DATA_DIR ?? './data', 'audit.jsonl');
  const days = Number.parseInt(env.RUNNER_AUDIT_RETENTION_DAYS ?? '30', 10);
  return createAuditLog(file, Date.now, {
    maxLines: Number.parseInt(env.RUNNER_AUDIT_MAX_LINES ?? '20000', 10),
    maxBytes: Number.parseInt(env.RUNNER_AUDIT_MAX_BYTES ?? String(5 * 1024 * 1024), 10),
    retentionMs: (Number.isFinite(days) ? days : 30) * 86_400_000,
  });
}

const isDirectRun = (process.argv[1] ?? '').replace(/\\/g, '/').endsWith('/runner.js');
if (isDirectRun) {
  const workspacesRoot = process.env.WORKSPACES_DIR ?? process.cwd();
  const port = Number(process.env.PORT ?? 9000);
  const host = process.env.HOST ?? '127.0.0.1';
  const secret = (process.env.RUNNER_SHARED_SECRET ?? '').trim() || undefined;
  const audit = buildAudit(process.env);
  const app = createRunnerApp({ env: process.env, workspacesRoot, host, port, ...(secret ? { secret } : {}), ...(audit ? { audit } : {}) });
  serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    console.log('[runner] ' + new Date().toISOString() + ' listening on ' + host + ':' + info.port + ', root=' + workspacesRoot
      + ', auth=' + (secret ? 'shared-secret' : 'NONE (loopback only!)') + ', audit=' + (audit ? audit.file : 'off'));
  });
}
