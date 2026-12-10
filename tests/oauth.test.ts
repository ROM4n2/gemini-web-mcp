import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';
import { b64url, createOAuthStore, verifyPkce } from '../src/auth/oauth.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'correct horse battery staple';
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const BIG = { adminLoginPerMinute: 1000, adminLoginBurst: 1000, oauthRegisterPerMinute: 1000, oauthRegisterBurst: 1000, oauthTokenPerMinute: 1000, oauthTokenBurst: 1000, mcpPerMinute: 1000, mcpBurst: 1000 };

const scryptHash = (password: string): string => {
  const salt = randomBytes(16);
  return 'scrypt:' + salt.toString('hex') + ':' + scryptSync(password, salt, 32).toString('hex');
};
const makeApp = (hash = scryptHash(PASSWORD)) => createApp({
  publicDomain: PUBLIC,
  allowedOrigins: ['https://gemini.google.com'],
  adminPasswordHash: hash,
  signingSecret: 's'.repeat(40),
  ctx,
  limits: BIG,
});
const app = makeApp();

const json = async (path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text(), headers: res.headers };
};
const login = async (target = app): Promise<string> => {
  const res = await target.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  expect(res.status).toBe(200);
  return ((res.headers.get('set-cookie') ?? '').split(';')[0]) ?? '';
};

describe('discovery', () => {
  it('serves RFC 9728 protected resource metadata', async () => {
    const r = await json('/.well-known/oauth-protected-resource');
    expect(r.status).toBe(200);
    expect((r.body as any).resource).toBe(`${PUBLIC}/mcp`);
  });
  it('serves RFC 8414 metadata with S256', async () => {
    const r = await json('/.well-known/oauth-authorization-server');
    expect((r.body as any).code_challenge_methods_supported).toContain('S256');
  });
  it('advertises the code response type Gemini requires', async () => {
    const r = await json('/.well-known/oauth-authorization-server');
    // Gemini Connected Apps: "response_types_supported Must contain the string code"
    expect((r.body as any).response_types_supported).toContain('code');
    expect((r.body as any).response_modes_supported).toContain('query');
  });
});

it('rejects /mcp without a bearer token and points at the metadata', async () => {
  const r = await json('/mcp', { method: 'POST', body: '{}' });
  expect(r.status).toBe(401);
  expect(r.headers.get('www-authenticate')).toContain('resource_metadata');
});

it('rejects a disallowed origin and a prefix-spoofed origin', async () => {
  for (const origin of ['https://evil.example', 'https://mcp.example.co']) {
    expect((await json('/mcp', { method: 'POST', headers: { origin }, body: '{}' })).status).toBe(403);
  }
});

it('allows anonymous DCR for trusted redirect hosts only', async () => {
  const ok = await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
  expect(ok.status).toBe(201);
  expect((ok.body as any).client_id).toMatch(/^gwm-/);
  const evil = await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://evil.example/cb'] }) });
  expect(evil.status).toBe(400);
  expect((evil.body as any).error).toBe('invalid_redirect_uri');
  expect((await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'cli', redirect_uris: ['http://localhost:3000/cb'] }) })).status).toBe(201);
  for (const uri of ['https://mcp.gemini.google.com/oauth/callback', 'https://accounts.google.com/oauth/callback', 'https://aistudio.google.com/mcp/cb', 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc']) {
    expect((await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'g', redirect_uris: [uri] }) })).status, uri).toBe(201);
  }
  expect((await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://notgoogle.com/cb'] }) })).status).toBe(400);
  expect((await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://google.com.evil.example/cb'] }) })).status).toBe(400);
});

it('rejects forged and malformed admin cookies', async () => {
  for (const cookie of ['gwm_admin=deadbeef', 'gwm_admin=', 'gwm_admin=123.abc', 'other=1']) {
    expect((await json('/oauth/authorize?client_id=x', { headers: { cookie } })).status, cookie).toBe(401);
  }
});

it('logging out clears the cookie', async () => {
  const res = await app.request('/admin/logout', { redirect: 'manual' });
  expect(res.status).toBe(302);
  expect(res.headers.get('set-cookie') ?? '').toContain('Max-Age=0');
});

it('recovers when Gemini presents a stale DCR client_id after redeploy', async () => {
  const cookie = await login();
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const redirect = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc';
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: 'gwm-stale-from-previous-deployment',
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 's',
    scope: 'mcp:read',
  });
  const res = await app.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get('location') ?? 'https://x/').searchParams.get('code') ?? '';
  expect(code.length).toBeGreaterThan(10);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: 'gwm-stale-from-previous-deployment', redirect_uri: redirect, code_verifier: verifier, resource: PUBLIC + '/mcp' });
  const tok = await app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  expect(tok.status).toBe(200);
});

it('accepts a rotated redirect_uri for a known client when the host is trusted', async () => {
  const cookie = await login();
  const reg = await app.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-OLD'] }) });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const rotated = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-NEW';
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: rotated, code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp:tools mcp:read mcp:write' });
  const res = await app.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get('location') ?? 'https://x/').searchParams.get('code') ?? '';
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: rotated, code_verifier: verifier, resource: PUBLIC + '/mcp' });
  const tok = await app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  expect(tok.status).toBe(200);
});

it('still rejects a rotated redirect_uri pointing at an untrusted host', async () => {
  const cookie = await login();
  const reg = await app.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-OLD'] }) });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: 'https://evil.example/r/user_bound_custom-mcp', code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read' });
  const res = await app.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { detail: string }).detail).toBe('redirect_uri not registered');
});

it('still rejects an unknown client_id with a disallowed redirect host', async () => {
  const cookie = await login();
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: 'gwm-unknown',
    redirect_uri: 'https://evil.example/callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'mcp:read',
  });
  const res = await app.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe('invalid_client');
});

it('still requires admin login at the authorize step', async () => {
  expect((await json('/oauth/authorize?client_id=x', {})).status).toBe(401);
});

describe('authorization code + PKCE', () => {
  const register = async (): Promise<string> => {
    const reg = await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
    return (reg.body as any).client_id as string;
  };
  const authorize = async (clientId: string, verifier: string, scope: string, cookie: string): Promise<string> => {
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const url = `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&scope=${encodeURIComponent(scope)}`;
    const res = await app.request(url, { headers: { cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location') ?? '').searchParams.get('code') ?? '';
  };
  const exchange = async (code: string, clientId: string, verifier: string) => json('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: `${PUBLIC}/mcp` }) });

  it('completes the flow; a read token cannot run a write tool', async () => {
    const cookie = await login();
    const clientId = await register();
    const verifier = b64url(randomBytes(48));
    expect(verifyPkce(verifier, b64url(createHash('sha256').update(verifier).digest()))).toBe(true);
    const code = await authorize(clientId, verifier, 'mcp:read', cookie);
    expect(code.length).toBeGreaterThan(10);
    const token = await exchange(code, clientId, verifier);
    expect(token.status).toBe(200);
    const headers = { authorization: `Bearer ${(token.body as any).access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const list = await json('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(list.status).toBe(200);
    const payload = typeof list.body === 'string' ? JSON.parse(list.body) : list.body;
    expect(payload.result.tools).toHaveLength(7);
    const write = await json('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell_exec', arguments: { mode: 'sync', workspace: 'demo', args: ['echo', 'x'] } } }) });
    expect(write.status).toBe(403);
  });

  it('accepts form-urlencoded token requests (RFC 6749 standard clients)', async () => {
    const cookie = await login();
    const clientId = await register();
    const verifier = b64url(randomBytes(48));
    const code = await authorize(clientId, verifier, 'mcp:read', cookie);
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: `${PUBLIC}/mcp` });
    const res = await app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.token_type).toBe('Bearer');
    expect(typeof body.access_token).toBe('string');
  });

  it('rejects a replayed authorization code', async () => {
    const cookie = await login();
    const clientId = await register();
    const verifier = b64url(randomBytes(48));
    const code = await authorize(clientId, verifier, 'mcp:read', cookie);
    expect((await exchange(code, clientId, verifier)).status).toBe(200);
    expect((await exchange(code, clientId, verifier)).status).toBe(400);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const cookie = await login();
    const clientId = await register();
    const verifier = b64url(randomBytes(48));
    const code = await authorize(clientId, verifier, 'mcp:read', cookie);
    const bad = await exchange(code, clientId, b64url(randomBytes(48)));
    expect(bad.status).toBe(400);
    expect((bad.body as any).error).toBe('invalid_grant');
  });
});

describe('admin login formats', () => {
  it('accepts the documented scrypt: format and rejects a wrong password', async () => {
    const scryptApp = makeApp(scryptHash('s3cret-pw'));
    expect((await scryptApp.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: 's3cret-pw' }) })).status).toBe(200);
    expect((await scryptApp.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: 'wrong' }) })).status).toBe(401);
  });
});

type TestApp = ReturnType<typeof createApp>;

describe('refresh_token grant (RFC 6749 section 6, RFC 9700 rotation)', () => {
  const clock = { now: 1_800_000_000_000 };
  const mk = (): TestApp => {
    clock.now = 1_800_000_000_000;
    const store = createOAuthStore(() => clock.now);
    return createApp({
      publicDomain: PUBLIC,
      allowedOrigins: ['https://gemini.google.com'],
      adminPasswordHash: scryptHash(PASSWORD),
      signingSecret: 's'.repeat(40),
      ctx,
      limits: BIG,
      store,
    });
  };

  const fullFlow = async (target: TestApp, scope = 'mcp:read'): Promise<{ clientId: string; access: string; refresh: string }> => {
    const reg = await target.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const login = await target.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
    const cookie = ((login.headers.get('set-cookie') ?? '').split(';')[0]) ?? '';
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({ client_id: clientId, redirect_uri: 'https://gemini.google.com/app', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope });
    const auth = await target.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
    const code = new URL(auth.headers.get('location') ?? 'https://x/').searchParams.get('code') ?? '';
    const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: PUBLIC + '/mcp' });
    const tok = (await (await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() })).json()) as { access_token: string; refresh_token: string };
    return { clientId, access: tok.access_token, refresh: tok.refresh_token };
  };

  const rotate = async (target: TestApp, refreshToken: string, extra: Record<string, string> = {}) => {
    const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, ...extra });
    const res = await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const mcpStatus = async (target: TestApp, access: string): Promise<number> => {
    const res = await target.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    return res.status;
  };

  it('rotates the refresh token and keeps the new access token usable', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const r = await rotate(target, first.refresh, { client_id: first.clientId });
    expect(r.status).toBe(200);
    expect(r.body.token_type).toBe('Bearer');
    expect(r.body.expires_in).toBe(3600);
    expect(r.body.access_token).not.toBe(first.access);
    expect(r.body.refresh_token).not.toBe(first.refresh);
    expect(r.body.scope).toBe('mcp:read');
    expect(await mcpStatus(target, String(r.body.access_token))).toBe(200);
  });

  it('rejects an unknown refresh token', async () => {
    const target = mk();
    const r = await rotate(target, 'not-a-real-token');
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_grant');
  });

  it('rejects an expired refresh token', async () => {
    const target = mk();
    const first = await fullFlow(target);
    clock.now += 31 * 86_400_000;
    const r = await rotate(target, first.refresh);
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_grant');
  });

  it('rejects a refresh token presented for another client', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const r = await rotate(target, first.refresh, { client_id: 'gwm-someone-else' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_grant');
    expect(await mcpStatus(target, first.access)).toBe(200);
  });

  it('rejects a refresh token scoped to another resource', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const r = await rotate(target, first.refresh, { resource: 'https://evil.example/mcp' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('invalid_grant');
  });

  it('revokes the whole family when a rotated refresh token is replayed after the grace window', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const rotated = await rotate(target, first.refresh);
    expect(rotated.status).toBe(200);
    clock.now += 31_000;
    const replay = await rotate(target, first.refresh);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(await mcpStatus(target, String(rotated.body.access_token))).toBe(401);
  });

  it('tolerates a replay inside the grace window without killing the family', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const rotated = await rotate(target, first.refresh);
    clock.now += 5_000;
    const replay = await rotate(target, first.refresh);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(await mcpStatus(target, String(rotated.body.access_token))).toBe(200);
  });

  it('advertises exactly the grant types it implements', async () => {
    const target = mk();
    const meta = (await (await target.request('/.well-known/oauth-authorization-server')).json()) as { grant_types_supported: string[] };
    expect([...meta.grant_types_supported].sort()).toEqual(['authorization_code', 'refresh_token']);
    const probe = await rotate(target, 'unknown-token');
    expect(probe.body.error).not.toBe('unsupported_grant_type');
  });

  it('rejects an unimplemented grant type explicitly', async () => {
    const target = mk();
    const form = new URLSearchParams({ grant_type: 'client_credentials' });
    const res = await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe('unsupported_grant_type');
  });

  it('revoking the rotated refresh token invalidates the issued access token', async () => {
    const target = mk();
    const first = await fullFlow(target);
    const rotated = await rotate(target, first.refresh);
    const rev = await target.request('/oauth/revoke', { method: 'POST', body: JSON.stringify({ token: String(rotated.body.refresh_token) }) });
    expect(rev.status).toBe(200);
    expect(await mcpStatus(target, String(rotated.body.access_token))).toBe(401);
  });
});
