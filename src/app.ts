import { Hono } from 'hono';
import type { Context } from 'hono';
import { createMcpServer, createTransport, SERVER_NAME, SERVER_VERSION } from './mcp/server.js';
import type { ToolContext } from './mcp/tools/context.js';
import {
  OAuthError, authorizationServerMetadata, createOAuthStore, protectedResourceMetadata, sha256, verifyPkce,
} from './auth/oauth.js';

export type AppDeps = {
  readonly publicDomain: string;
  readonly allowedOrigins: readonly string[];
  readonly adminPasswordHash: string;
  readonly ctx: ToolContext;
  readonly store?: ReturnType<typeof createOAuthStore>;
};

const timingSafeEqualStr = (a: string, b: string): boolean => {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && require0(ab, bb);
};
function require0(a: Buffer, b: Buffer): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  const store = deps.store ?? createOAuthStore();
  const resource = `${deps.publicDomain}/mcp`;

  app.get('/', (c) => c.json({ name: SERVER_NAME, version: SERVER_VERSION, mcp: '/mcp', health: '/healthz' }));
  app.get('/healthz', (c) => c.json({ status: 'ok', version: SERVER_VERSION }));
  app.get('/.well-known/oauth-protected-resource', (c) => c.json(protectedResourceMetadata(deps.publicDomain)));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json(authorizationServerMetadata(deps.publicDomain)));

  app.post('/oauth/register', async (c) => {
    const body = await safeJson(c);
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
    try {
      const client = store.registerClient({ name: String(body.client_name ?? 'client'), redirectUris: uris });
      return c.json({ client_id: client.clientId, client_name: client.name, redirect_uris: client.redirectUris }, 201);
    } catch (err) {
      return c.json({ error: (err as OAuthError).code ?? 'invalid_client_metadata' }, 400);
    }
  });

  app.get('/oauth/authorize', (c) => {
    const q = c.req.query();
    const client = store.clients.get(String(q.client_id ?? ''));
    if (!client) return c.json({ error: 'invalid_client' }, 400);
    const redirectUri = String(q.redirect_uri ?? '');
    if (!client.redirectUris.includes(redirectUri)) return c.json({ error: 'invalid_request', detail: 'redirect_uri not registered' }, 400);
    if (q.code_challenge_method !== 'S256') return c.json({ error: 'invalid_request', detail: 'S256 required' }, 400);
    if (!q.code_challenge) return c.json({ error: 'invalid_request', detail: 'code_challenge required' }, 400);
    const code = store.issueCode({
      clientId: client.clientId,
      redirectUri,
      challenge: String(q.code_challenge),
      scope: String(q.scope ?? 'mcp:tools'),
      resource: String(q.resource ?? resource),
    });
    const url = new URL(redirectUri);
    url.searchParams.set('code', code);
    if (q.state) url.searchParams.set('state', String(q.state));
    return c.redirect(url.toString());
  });

  app.post('/oauth/token', async (c) => {
    const body = await safeJson(c);
    try {
      if (body.grant_type !== 'authorization_code') throw new OAuthError('unsupported_grant_type', 'only authorization_code');
      const rec = store.consumeCode({
        code: String(body.code ?? ''),
        clientId: String(body.client_id ?? ''),
        redirectUri: String(body.redirect_uri ?? ''),
        verifier: String(body.code_verifier ?? ''),
        resource: String(body.resource ?? resource),
      });
      const issued = store.issueToken({ clientId: rec.clientId, scope: rec.scope, resource: rec.resource });
      return c.json({ access_token: issued.access, refresh_token: issued.refresh, token_type: 'Bearer', expires_in: issued.expiresIn, scope: rec.scope });
    } catch (err) {
      const e = err as OAuthError;
      return c.json({ error: e.code ?? 'invalid_grant', error_description: e.message }, 400);
    }
  });

  app.post('/oauth/revoke', async (c) => {
    const body = await safeJson(c);
    const rec = store.tokens.get(sha256(String(body.token ?? '')));
    if (rec) store.revokeFamily(rec.family);
    return c.json({ revoked: Boolean(rec) });
  });

  app.post('/mcp', async (c) => {
    const origin = c.req.header('origin');
    if (origin && !deps.allowedOrigins.includes(origin) && !deps.publicDomain.startsWith(origin)) {
      return c.json({ error: 'origin_not_allowed' }, 403);
    }
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token) {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${deps.publicDomain}/.well-known/oauth-protected-resource"`);
      return c.json({ error: 'unauthorized' }, 401);
    }
    let record;
    try {
      record = store.verifyAccess(token, deps.publicDomain);
    } catch {
      c.header('WWW-Authenticate', `Bearer error="invalid_token"`);
      return c.json({ error: 'invalid_token' }, 401);
    }
    const server = createMcpServer(deps.ctx);
    const transport = createTransport();
    await server.connect(transport);
    const response = await transport.handleRequest(c.req.raw, { parsedBody: await safeJson(c) });
    if (!store.hasScope(record, 'read')) return c.json({ error: 'insufficient_scope' }, 403);
    return response;
  });

  return app;
}

async function safeJson(c: Context): Promise<Record<string, unknown>> {
  try {
    return (await c.req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export { verifyPkce, timingSafeEqualStr };
