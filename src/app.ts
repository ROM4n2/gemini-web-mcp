import { Hono } from 'hono';
import type { Context } from 'hono';
import { createHash, createHmac, scryptSync, timingSafeEqual as tsEqual } from 'node:crypto';
import { LIMITS, RateLimiter, type LimitConfig } from './core/rateLimit.js';
import { createMcpServer, createTransport, SERVER_NAME, SERVER_VERSION } from './mcp/server.js';
import { TOOLS } from './mcp/tools/index.js';
import type { ToolContext } from './mcp/tools/context.js';
import {
  OAuthError, authorizationServerMetadata, createOAuthStore, protectedResourceMetadata,
} from './auth/oauth.js';

export type AppDeps = {
  readonly publicDomain: string;
  readonly allowedOrigins: readonly string[];
  readonly adminPasswordHash: string;
  readonly signingSecret: string;
  readonly adminEnabled?: boolean;
  readonly trustProxy?: boolean;
  readonly allowedRedirectHosts?: readonly string[];
  readonly limiter?: RateLimiter;
  readonly limits?: Partial<LimitConfig>;
  readonly upstreamMcpUrl?: string;
  readonly upstreamTimeoutMs?: number;
  readonly runnerSharedSecret?: string;
  readonly ctx: ToolContext;
  readonly store?: ReturnType<typeof createOAuthStore>;
};

const COOKIE = 'gwm_admin';

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const store = deps.store ?? createOAuthStore();
  const resource = `${deps.publicDomain}/mcp`;
  const adminEnabled = deps.adminEnabled ?? deps.adminPasswordHash.length > 0;
  const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
  const macro = (payload: string): string => createHmac('sha256', deps.signingSecret).update('admin').update(payload).digest('hex');
  const cookieValue = (): string => {
    const iat = String(Date.now());
    return `${iat}.${macro(iat)}`;
  };
  const cookieValid = (raw: string): boolean => {
    const [iat, mac] = raw.split('.');
    if (!iat || !mac) return false;
    const issued = Number(iat);
    if (!Number.isFinite(issued) || Date.now() - issued > SESSION_TTL_MS) return false;
    const expected = macro(iat);
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    return a.length === b.length && tsEqual(a, b);
  };
  const limiter = deps.limiter ?? new RateLimiter();
  const L = { ...LIMITS, ...(deps.limits ?? {}) };
  const redirectHosts = deps.allowedRedirectHosts ?? ['google.com', 'googleapis.com', 'googleusercontent.com', 'localhost', '127.0.0.1'];
  const clientKey = (c: Context): string => {
    if (deps.trustProxy) {
      const xff = c.req.header('x-forwarded-for');
      const first = xff?.split(',')[0]?.trim();
      if (first) return first;
    }
    return 'direct';
  };
  const limited = (c: Context, perMinute: number, burst: number): Response | undefined => {
    const decision = limiter.take(`${c.req.path}:${clientKey(c)}`, perMinute, burst);
    if (decision.allowed) return undefined;
    c.header('Retry-After', String(decision.retryAfterSec));
    return c.json({ error: 'rate_limited', retry_after: decision.retryAfterSec }, 429);
  };
  const isAdmin = (c: Context): boolean => {
    if (!adminEnabled) return true;
    const raw = c.req.header('cookie') ?? '';
    for (const part of raw.split(';')) {
      const [k, v] = part.trim().split('=');
      if (k === COOKIE && v) return cookieValid(v);
    }
    return false;
  };

  app.get('/', (c) => {
    if (isAdmin(c)) {
      return c.html(portalPage(true));
    }
    return c.html(portalPage(false));
  });
  app.get('/healthz', (c) => c.json({ status: 'ok', version: SERVER_VERSION }));
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(deps.publicDomain)));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(authorizationServerMetadata(deps.publicDomain)));

  app.post('/admin/login', async (c) => {
    const blocked = limited(c, L.adminLoginPerMinute, L.adminLoginBurst);
    if (blocked) return blocked;
    const body = await safeBody(c);
    if (!adminEnabled) return c.json({ error: 'admin disabled' }, 400);
    if (!verifyAdminPassword(String(body.password ?? ''), deps.adminPasswordHash)) {
      return c.json({ error: 'invalid_password' }, 401);
    }
    c.header('Set-Cookie', `${COOKIE}=${cookieValue()}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=43200`);
    return c.json({ ok: true });
  });

  app.get('/admin/logout', (c) => {
    c.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`);
    return c.redirect('/');
  });

  app.post('/oauth/register', async (c) => {
    const blocked = limited(c, L.oauthRegisterPerMinute, L.oauthRegisterBurst);
    if (blocked) return blocked;
    const body = await safeBody(c);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    // RFC 7591 DCR 属公开端点（PKCE + 管理员授权环节才是真正的门禁）。
    // 但 redirect_uri 必须指向受信客户端域，否则授权页会把 code 送到第三方。
    const rejected = uris.filter((u) => !isAllowedRedirect(u, redirectHosts));
    if (rejected.length > 0) {
      // 诊断用：Google 端真实使用的重定向 URI 可能变化，记录被拒的值（URL 本身不含秘密）
      console.warn(`[oauth] rejected redirect_uris: ${JSON.stringify(rejected)}`);
      return c.json({ error: 'invalid_redirect_uri', detail: `not allowed: ${rejected.join(', ')}` }, 400);
    }
    try {
      const client = store.registerClient({ name: String(body.client_name ?? 'client'), redirectUris: uris });
      return c.json({ client_id: client.clientId, client_name: client.name, redirect_uris: client.redirectUris }, 201);
    } catch (err) {
      return c.json({ error: (err as OAuthError).code ?? 'invalid_client_metadata' }, 400);
    }
  });

  app.get('/oauth/authorize', (c) => {
    const q = c.req.query();
    if (!isAdmin(c)) {
      return c.html(loginPage(q), 401);
    }
    let client = store.clients.get(String(q.client_id ?? ''));
    const redirectUri = String(q.redirect_uri ?? '');
    // Gemini 会长期缓存 DCR 拿到的 client_id，还可能为同一个 Connector 轮换 redirect_uri 的末端 ID；
    // 而 client_id + 管理员 cookie + PKCE S256 才是真正的门禁。因此：
    //   未知 client_id → 按受信回调域即时建档（沿用出示的 id）；
    //   已知 client 但 redirect_uri 不在登记表 → 仅在受信域名内补登该 URI，否则仍拒绝。
    if (!client) {
      if (!isAllowedRedirect(redirectUri, redirectHosts)) return c.json({ error: 'invalid_client' }, 400);
      client = store.registerClient({ name: 'gemini-recovered', redirectUris: [redirectUri], clientId: String(q.client_id) });
      console.warn('[oauth] adopted unknown client_id ' + String(q.client_id) + ' from ' + new URL(redirectUri).hostname);
    } else if (!client.redirectUris.includes(redirectUri)) {
      if (!isAllowedRedirect(redirectUri, redirectHosts)) {
        return c.json({ error: 'invalid_request', detail: 'redirect_uri not registered' }, 400);
      }
      client = store.registerClient({ name: client.name, redirectUris: [...client.redirectUris, redirectUri], clientId: client.clientId });
      console.warn('[oauth] registered new redirect_uri for ' + client.clientId + ': ' + new URL(redirectUri).hostname);
    }
    if (q.code_challenge_method !== 'S256' || !q.code_challenge) return c.json({ error: 'invalid_request', detail: 'S256 required' }, 400);
    const scope = String(q.scope ?? 'mcp:read');
    const code = store.issueCode({ clientId: client.clientId, redirectUri, challenge: String(q.code_challenge), scope, resource: String(q.resource ?? resource) });
    const url = new URL(redirectUri);
    url.searchParams.set('code', code);
    if (q.state) url.searchParams.set('state', String(q.state));
    return c.redirect(url.toString());
  });

  app.post('/oauth/token', async (c) => {
    const blocked = limited(c, L.oauthTokenPerMinute, L.oauthTokenBurst);
    if (blocked) return blocked;
    const body = await safeBody(c);
    const grant = String(body.grant_type ?? '');
    try {
      if (grant === 'authorization_code') {
        // 单次落盘：兑换 code 与签发令牌必须在同一事务里，避免“code 已消费、令牌未落盘”
        const clientId = String(body.client_id ?? '');
        const issued = store.exchangeCode({
          code: String(body.code ?? ''),
          ...(clientId ? { clientId } : {}),
          redirectUri: String(body.redirect_uri ?? ''),
          verifier: String(body.code_verifier ?? ''),
          resource: String(body.resource ?? resource),
        });
        return c.json({ access_token: issued.access, refresh_token: issued.refresh, token_type: 'Bearer', expires_in: issued.expiresIn, scope: issued.scope });
      }
      if (grant === 'refresh_token') {
        const rotated = store.consumeRefresh({
          token: String(body.refresh_token ?? ''),
          ...(body.client_id ? { clientId: String(body.client_id) } : {}),
          ...(body.resource ? { resource: String(body.resource) } : {}),
        });
        return c.json({ access_token: rotated.access, refresh_token: rotated.refresh, token_type: 'Bearer', expires_in: rotated.expiresIn, scope: rotated.scope });
      }
      throw new OAuthError('unsupported_grant_type', `unsupported grant_type: ${grant || '(missing)'}`);
    } catch (err) {
      const e = err as OAuthError;
      console.warn(`[oauth] token error: ${e.code} (grant=${grant || 'missing'}: ${e.message})`);
      return c.json({ error: e.code ?? 'invalid_grant', error_description: e.message }, 400);
    }
  });

  app.post('/oauth/revoke', async (c) => {
    const body = await safeBody(c);
    const hash = createHash('sha256').update(String(body.token ?? '')).digest('hex');
    const rec = store.tokens.get(hash);
    if (rec) store.revokeFamily(rec.family);
    return c.json({ revoked: Boolean(rec) });
  });

  /** 转发到本机执行器（经反向隧道到达）；网关只做认证与策略，不碰用户文件。 */
  const forwardUpstream = async (c: Context, method: 'GET' | 'POST', payload?: string): Promise<Response> => {
    if (!deps.upstreamMcpUrl) return c.json({ error: 'not_configured' }, 503);
    const headers: Record<string, string> = {
      accept: c.req.header('accept') ?? 'application/json, text/event-stream',
      'content-type': c.req.header('content-type') ?? 'application/json',
    };
    const sessionId = c.req.header('mcp-session-id');
    if (sessionId) headers['mcp-session-id'] = sessionId;
    if (deps.runnerSharedSecret) headers['x-gwm-runner-secret'] = deps.runnerSharedSecret;
    const timeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    let up: Response;
    try {
      up = await fetch(`${deps.upstreamMcpUrl}/mcp`, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      return upstreamFailure(c, method, err);
    }
    const outHeaders: Record<string, string> = { 'content-type': up.headers.get('content-type') ?? 'application/json' };
    const upstreamSession = up.headers.get('mcp-session-id');
    if (upstreamSession) outHeaders['mcp-session-id'] = upstreamSession;
    // GET 用于 SSE：保持流式透传（body 阶段的错误只能表现为流中断）；POST 缓冲后统一映射 502/504
    if (method === 'GET') return c.body(up.body as ReadableStream, up.status as 200, outHeaders);
    try {
      return c.body(await up.text(), up.status as 200, outHeaders);
    } catch (err) {
      return upstreamFailure(c, method, err);
    }
  };

  /** 统一鉴权 + Origin 校验 + 限速：GET 与 POST 一视同仁（GET 也直达 runner，不能裸奔）。 */
  const gateMcp = (c: Context): Response | ReturnType<typeof store.verifyAccess> => {
    const blocked = limited(c, L.mcpPerMinute, L.mcpBurst);
    if (blocked) return blocked;
    const origin = c.req.header('origin');
    if (origin && !isAllowedOrigin(origin, deps.allowedOrigins)) return c.json({ error: 'origin_not_allowed' }, 403);
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${deps.publicDomain}/.well-known/oauth-protected-resource"`);
      return c.json({ error: 'unauthorized' }, 401);
    }
    try {
      return store.verifyAccess(token, deps.publicDomain);
    } catch {
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json({ error: 'invalid_token' }, 401);
    }
  };

  app.get('/mcp', async (c) => {
    const gated = gateMcp(c);
    if (gated instanceof Response) return gated;
    return forwardUpstream(c, 'GET');
  });

  app.post('/mcp', async (c) => {
    const record = gateMcp(c);
    if (record instanceof Response) return record;
    const body = await safeBody(c);
    const denial = authorizeCall(body, record, store);
    if (denial) return c.json({ error: denial.error }, denial.status);
    if (deps.upstreamMcpUrl) return forwardUpstream(c, 'POST', JSON.stringify(body));
    const server = createMcpServer(deps.ctx);
    const transport = createTransport();
    await server.connect(transport);
    return transport.handleRequest(c.req.raw, { parsedBody: body });
  });

  return app;
}

const DEFAULT_UPSTREAM_TIMEOUT_MS = 600_000;

/** 对外只暴露错误类别（cause.code / 错误名），完整 message 只进服务端日志，避免泄露内部主机端口。 */
function describeUpstreamError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown';
  const cause = (err as { cause?: { code?: string } }).cause;
  return cause?.code ?? err.name;
}

function upstreamFailure(c: Context, method: string, err: unknown): Response {
  const detail = describeUpstreamError(err);
  const timedOut = err instanceof Error && err.name === 'TimeoutError';
  const cause = (err as { cause?: { message?: string } }).cause;
  console.warn(`[upstream] ${method} failed (${detail}): ${err instanceof Error ? err.message : String(err)}${cause?.message ? ' / ' + cause.message : ''}`);
  return timedOut
    ? c.json({ error: 'upstream_timeout', detail }, 504)
    : c.json({ error: 'upstream_unreachable', detail }, 502);
}

export function isAllowedRedirect(uri: string, hosts: readonly string[]): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  const host = u.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1';
  const schemeOk = u.protocol === 'https:' || (isLoopback && u.protocol === 'http:');
  if (!schemeOk) return false;
  if (isLoopback) return hosts.some((h) => h.toLowerCase() === 'localhost' || h.toLowerCase() === '127.0.0.1');
  // Google 各产品回调域名可能细分（gemini./accounts./aistudio.），因此按后缀匹配受信顶级域
  return hosts.some((h) => {
    const allowed = h.toLowerCase();
    return host === allowed || host.endsWith('.' + allowed);
  });
}

function isAllowedOrigin(origin: string, allowed: readonly string[]): boolean {
  let normalized: string;
  try { normalized = new URL(origin).origin; } catch { return false; }
  return allowed.includes(normalized);
}

type Denial = { readonly status: 403; readonly error: string } | undefined;

/** Pre-execution authorization: check the tool's required scope BEFORE the tool runs. */
export function authorizeCall(body: Record<string, unknown>, record: { scope: string }, store: { hasScope(r: { scope: string }, s: 'read' | 'write'): boolean }): Denial {
  if (body.method !== 'tools/call') return undefined;
  const params = (body.params ?? {}) as { name?: string };
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) return undefined;
  const ok = store.hasScope({ scope: record.scope }, tool.requiredScope);
  return ok ? undefined : { status: 403, error: 'insufficient_scope' };
}

function verifyAdminPassword(password: string, hash: string): boolean {
  if (!hash) return false;
  if (hash.startsWith('scrypt:')) {
    const [, saltHex, keyHex] = hash.split(':');
    if (!saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return tsEqual(expected, actual);
  }
  return false;
}

function portalPage(authed: boolean): string {
  const body = authed
    ? '<p>已登录。回到 Gemini 里添加 Connector，URL 填：</p><code>https://mcp.xn--my-qc1d4t.world/mcp</code><p style="color:#555">浏览器弹出的授权页会自动通过，不会再次要密码。</p>'
    : `<p>这是你自己的 MCP 网关管理员入口。输入口令登录后，回到 Gemini 添加 Connector。</p>
<form onsubmit="event.preventDefault();fetch('/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:this.p.value})}).then(r=>r.ok?location.reload():alert('口令错误'))"><input name=p type=password placeholder="管理员口令" autofocus style="padding:.6rem;width:100%"><button style="margin-top:.6rem;padding:.6rem 1.2rem">登录</button></form>`;
  return `<!doctype html><meta charset=utf-8><title>${SERVER_NAME}</title><meta name=viewport content="width=device-width,initial-scale=1"><body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem"><h2>${SERVER_NAME}</h2><p style="color:#555">MCP endpoint: <code>/mcp</code></p>${body}</body>`;
}

function loginPage(q: Record<string, string | undefined>): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (typeof v === 'string') params.set(k, v);
  const next = `/oauth/authorize?${params.toString()}`;
  return `<!doctype html><meta charset=utf-8><title>gemini-web-mcp admin</title><body style="font-family:system-ui;max-width:28rem;margin:4rem auto"><h3>Admin login</h3><form method=post action="/admin/login?next=${encodeURIComponent(next)}" onsubmit="event.preventDefault();fetch(this.action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:this.p.value})}).then(r=>r.ok?location.reload():alert('wrong password'))"><input name=p type=password placeholder=password autofocus style="padding:.5rem;width:100%"><button style="margin-top:.5rem;padding:.5rem 1rem">Sign in</button></form></body>`;
}

/**
 * OAuth 2.0 (RFC 6749 §4.1.3) 规定 token 端点使用 application/x-www-form-urlencoded；
 * 浏览器表单也是 form 编码。JSON 仅为兼容自研客户端，两种都要支持。
 */
async function safeBody(c: Context): Promise<Record<string, unknown>> {
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('application/x-www-form-urlencoded')) {
    try {
      const form = await c.req.parseBody();
      return Object.fromEntries(Object.entries(form).map(([k, v]) => [k, typeof v === 'string' ? v : '']));
    } catch { return {}; }
  }
  try { return (await c.req.json()) as Record<string, unknown>; } catch { return {}; }
}