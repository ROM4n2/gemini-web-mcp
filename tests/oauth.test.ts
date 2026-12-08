import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';
import { b64url, verifyPkce } from '../src/auth/oauth.js';

const PUBLIC = 'https://mcp.example.com';
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const app = createApp({ publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: '', ctx });

const json = async (path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text(), headers: res.headers };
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

it('rejects a disallowed origin', async () => {
  const r = await json('/mcp', { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' });
  expect(r.status).toBe(403);
});

describe('authorization code + PKCE', () => {
  it('completes the full flow and returns a working access token', async () => {
    const reg = await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
    expect(reg.status).toBe(201);
    const clientId = (reg.body as any).client_id as string;
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    expect(verifyPkce(verifier, challenge)).toBe(true);
    const authorizeUrl = `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=xyz&scope=mcp:write`;
    const authRes = await app.request(authorizeUrl, { redirect: 'manual' });
    expect(authRes.status).toBe(302);
    const location = authRes.headers.get('location') ?? '';
    const code = new URL(location).searchParams.get('code') ?? '';
    expect(code.length).toBeGreaterThan(10);
    expect(new URL(location).searchParams.get('state')).toBe('xyz');
    const token = await json('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: `${PUBLIC}/mcp` }) });
    expect(token.status).toBe(200);
    const access = (token.body as any).access_token as string;
    const list = await json('/mcp', { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    expect(list.status).toBe(200);
    const payload = typeof list.body === 'string' ? JSON.parse(list.body) : list.body;
    expect(payload.result.tools).toHaveLength(7);
  });

  it('rejects a wrong PKCE verifier', async () => {
    const reg = await json('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'x', redirect_uris: ['https://gemini.google.com/app'] }) });
    const clientId = (reg.body as any).client_id as string;
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const authorizeUrl = `/oauth/authorize?client_id=${clientId}&redirect_uri=${encodeURIComponent('https://gemini.google.com/app')}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&scope=mcp:tools`;
    const authRes = await app.request(authorizeUrl, { redirect: 'manual' });
    const code = new URL(authRes.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const bad = await json('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: b64url(randomBytes(48)), resource: `${PUBLIC}/mcp` }) });
    expect(bad.status).toBe(400);
    expect((bad.body as any).error).toBe('invalid_grant');
  });
});
