import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';
import { b64url, verifyPkce } from '../src/auth/oauth.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'correct horse battery staple';
const scryptHash = (password: string): string => {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32);
  return 'scrypt:' + salt.toString('hex') + ':' + key.toString('hex');
};
const adminHash = scryptHash(PASSWORD);
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const app = createApp({ publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: adminHash, signingSecret: 's'.repeat(40), ctx, limits: { adminLoginPerMinute: 1000, adminLoginBurst: 1000, oauthRegisterPerMinute: 1000, oauthRegisterBurst: 1000, oauthTokenPerMinute: 1000, oauthTokenBurst: 1000, mcpPerMinute: 1000, mcpBurst: 1000 } });

const json = async (path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: ct.includes('json') ? await res.json() : await res.text(), headers: res.headers };
};
const login = async (): Promise<string> => {
  const res = await app.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  expect(res.status).toBe(200);
  return res.headers.get('set-cookie') ?? '';
};

describe('discovery', () => {
  it('serves RFC 9728 protected resource metadata', async () => {
    const r = await json('/.well-known/oauth-protected-resource');
    expect(r.status).toBe(200);
    expect((r.body as any).resource).toBe(`${PUBLIC}/mcp`);
  });
  it('serves RFC 8414 authorization server metadata with S256', async () => {
    const r = await json('/.well-known/oauth-authorization-server');
    expect((r.body as any).code_challenge_methods_supported).toContain('S256');
  });
});

it('rejects /mcp without a bearer token and points at the metadata', async () => {
  const r = await json('/mcp', { method: 'POST', body: '{}' });
  expect(r.status).toBe(401);
  expect(r.headers.get('www-authenticate')).toContain('resource_metadata');
});

it('rejects a disallowed origin and a prefix-spoofed origin', async () => {
  for (const origin of ['https://evil.example', 'https://mcp.example.co']) {
    const r = await json('/mcp', { method: 'POST', headers: { origin }, body: '{}' });
    expect(r.status).toBe(403);
  }
});

it('requires admin login before registration or authorization (R2)', async () => {
  expect((await json('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://gemini.google.com/app'] }) })).status).toBe(401);
  expect((await json('/oauth/authorize?client_id=x', {})).status).toBe(401);
  const cookie = await login();
  expect(cookie).toContain('gwm_admin=');
  const reg = await json('/oauth/register', { method: 'POST', headers: { cookie }, body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
  expect(reg.status).toBe(201);
});

describe('authorization code + PKCE', () => {
  it('completes the flow; read token cannot run a write tool (R1)', async () => {
    const cookie = await login();
    const reg = await json('/oauth/register', { method: 'POST', headers: { cookie }, body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
    const clientId = (reg.body as any).client_id as string;
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    expect(verifyPkce(verifier, challenge)).toBe(true);
    const authorizeUrl = `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&scope=mcp:read`;
    const authRes = await app.request(authorizeUrl, { headers: { cookie }, redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const location = authRes.headers.get('location') ?? '';
    const code = new URL(location).searchParams.get('code') ?? '';
    expect(new URL(location).searchParams.get('state')).toBe('xyz');
    const token = await json('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: `${PUBLIC}/mcp` }) });
    expect(token.status).toBe(200);
    const access = (token.body as any).access_token as string;
    const headers = { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const list = await json('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(list.status).toBe(200);
    const payload = typeof list.body === 'string' ? JSON.parse(list.body) : list.body;
    expect(payload.result.tools).toHaveLength(7);
    const write = await json('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell_exec', arguments: { mode: 'sync', workspace: 'demo', args: ['echo', 'x'] } } }) });
    expect(write.status).toBe(403);
    expect((write.body as any).error).toBe('insufficient_scope');
  });

  it('rejects a replayed authorization code', async () => {
    const cookie = await login();
    const reg = await json('/oauth/register', { method: 'POST', headers: { cookie }, body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://gemini.google.com/app'] }) });
    const clientId = (reg.body as any).client_id as string;
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const authorizeUrl = `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=mcp:read`;
    const authRes = await app.request(authorizeUrl, { headers: { cookie }, redirect: 'manual' });
    const code = new URL(authRes.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const body = JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: `${PUBLIC}/mcp` });
    expect((await json('/oauth/token', { method: 'POST', body })).status).toBe(200);
    expect((await json('/oauth/token', { method: 'POST', body })).status).toBe(400);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const cookie = await login();
    const reg = await json('/oauth/register', { method: 'POST', headers: { cookie }, body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://gemini.google.com/app'] }) });
    const clientId = (reg.body as any).client_id as string;
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const authRes = await app.request(`/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=mcp:read`, { headers: { cookie }, redirect: 'manual' });
    const code = new URL(authRes.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const bad = await json('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: b64url(randomBytes(48)), resource: `${PUBLIC}/mcp` }) });
    expect(bad.status).toBe(400);
    expect((bad.body as any).error).toBe('invalid_grant');
  });
});
describe('admin login formats', () => {
  it('accepts the documented scrypt: format', async () => {
    const salt = randomBytes(16).toString('hex');
    const key = scryptSync('s3cret-pw', Buffer.from(salt, 'hex'), 32).toString('hex');
    const scryptApp = createApp({ publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: `scrypt:${salt}:${key}`, signingSecret: 's'.repeat(40), ctx });
    const ok = await scryptApp.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: 's3cret-pw' }) });
    expect(ok.status).toBe(200);
    const bad = await scryptApp.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: 'wrong' }) });
    expect(bad.status).toBe(401);
  });
});