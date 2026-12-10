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
  /** SSE keep-alive 间隔；测试可注入更短的值。 */
  readonly sseKeepAliveMs?: number;
};

/**
 * MCP Streamable HTTP 客户端在 initialize 之后会用 GET /mcp 打开服务端事件通道。
 * 本执行器从不主动推送消息，因此提供一条只发 keep-alive 注释的合规 SSE 流（200 + text/event-stream）。
 * 不这样做客户端会收到 405 并可能判定关联失败。
 */
const openEventStream = (keepAliveMs: number, signal: AbortSignal): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const stop = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        try { controller.close(); } catch { /* already closed by client */ }
      };
      const push = (chunk: string): void => {
        if (closed) return;
        // 慢读/不读的客户端：宁可丢 keep-alive 也不无限入队（有界内存）。
        if ((controller.desiredSize ?? 0) <= 0) return;
        try { controller.enqueue(encoder.encode(chunk)); } catch { stop(); }
      };
      const timer = setInterval(() => push(': keep-alive ' + Date.now().toString() + '\n\n'), keepAliveMs);
      if (signal.aborted) { stop(); return; }
      signal.addEventListener('abort', stop, { once: true });
      push(': connected\n\n');
    },
  });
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
  app.get('/mcp', (c) => new Response(openEventStream(opts.sseKeepAliveMs ?? 15_000, c.req.raw.signal), {
    status: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' },
  }));

  app.post('/mcp', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const startedAt = Date.now();
    const server = createMcpServer(ctx);
    const transport = createTransport();
    await server.connect(transport);
    const response = await transport.handleRequest(c.req.raw, { parsedBody: body });
    // 审计是旁路：写失败绝不能把已执行完的工具调用变成 500（否则客户端重试会重复副作用）。
    if (opts.audit && body.method === 'tools/call') {
      try {
        const params = (body.params ?? {}) as { name?: string; arguments?: unknown };
        opts.audit.append({
          at: new Date().toISOString(),
          tool: String(params.name ?? 'unknown'),
          args: summarizeArgs(params.arguments),
          ms: Date.now() - startedAt,
          ok: response.status < 400,
        });
      } catch (err) {
        console.warn('[runner] audit append failed (ignored): ' + (err instanceof Error ? err.message : String(err)));
      }
    }
    return response;
  });

  // GET/POST 之外的 /mcp 方法：405 + Allow（HTTP 语义要求 405 标明允许的方法）。
  app.all('/mcp', (c) => c.json({ error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' }));

  return app;
}

const positiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

function buildAudit(env: Record<string, string | undefined>): AuditLog | undefined {
  if ((env.RUNNER_AUDIT ?? '').toLowerCase() === 'off') return undefined;
  const file = env.RUNNER_AUDIT_FILE ?? join(env.DATA_DIR ?? './data', 'audit.jsonl');
  return createAuditLog(file, Date.now, {
    maxLines: positiveInt(env.RUNNER_AUDIT_MAX_LINES, 20_000),
    maxBytes: positiveInt(env.RUNNER_AUDIT_MAX_BYTES, 5 * 1024 * 1024),
    retentionMs: positiveInt(env.RUNNER_AUDIT_RETENTION_DAYS, 30) * 86_400_000,
  });
}

const isDirectRun = (process.argv[1] ?? '').replace(/\\/g, '/').endsWith('/runner.js');
if (isDirectRun) {
  const workspacesRoot = process.env.WORKSPACES_DIR ?? process.cwd();
  const port = Number(process.env.PORT ?? 9000);
  const host = process.env.HOST ?? '127.0.0.1';
  const secret = (process.env.RUNNER_SHARED_SECRET ?? '').trim();
  if (secret.length > 0 && secret.length < 32) {
    console.error('[runner] RUNNER_SHARED_SECRET must be >= 32 characters'); process.exit(1);
  }
  // fail-closed：没有密钥就不启动（loopback-only 的本地调试需显式 RUNNER_ALLOW_NO_AUTH=1）
  if (secret.length === 0 && process.env.RUNNER_ALLOW_NO_AUTH !== '1') {
    console.error('[runner] RUNNER_SHARED_SECRET is required (set RUNNER_ALLOW_NO_AUTH=1 only for local debugging)'); process.exit(1);
  }
  const audit = buildAudit(process.env);
  const app = createRunnerApp({ env: process.env, workspacesRoot, host, port, ...(secret.length > 0 ? { secret } : {}), ...(audit ? { audit } : {}) });
  serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    console.log('[runner] ' + new Date().toISOString() + ' listening on ' + host + ':' + info.port + ', root=' + workspacesRoot
      + ', auth=' + (secret ? 'shared-secret' : 'NONE (loopback only!)') + ', audit=' + (audit ? audit.file : 'off'));
  });
}
