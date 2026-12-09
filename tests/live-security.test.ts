import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'live-check-password';
const salt = randomBytes(16);
const adminHash = 'scrypt:' + salt.toString('hex') + ':' + scryptSync(PASSWORD, salt, 32).toString('hex');
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const app = createApp({ publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: adminHash, signingSecret: 's'.repeat(40), ctx, limits: { adminLoginPerMinute: 1000, adminLoginBurst: 1000, oauthRegisterPerMinute: 1000, oauthRegisterBurst: 1000, oauthTokenPerMinute: 1000, oauthTokenBurst: 1000, mcpPerMinute: 1000, mcpBurst: 1000 } });

describe('live adversarial checks', () => {
  it('denies a read token on a write tool end-to-end', async () => {
    const login = await app.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const reg = await (await app.request('/oauth/register', { method: 'POST', headers: { cookie }, body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) })).json() as { client_id: string };
    const verifier = randomBytes(48).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const auth = await app.request('/oauth/authorize?client_id=' + reg.client_id + '&redirect_uri=' + encodeURIComponent('https://gemini.google.com/app') + '&response_type=code&code_challenge=' + challenge + '&code_challenge_method=S256&scope=mcp:read', { headers: { cookie }, redirect: 'manual' });
    const code = new URL(auth.headers.get('location') ?? '').searchParams.get('code');
    const tok = await (await app.request('/oauth/token', { method: 'POST', body: JSON.stringify({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: PUBLIC + '/mcp' }) })).json() as { access_token: string };
    const headers = { authorization: 'Bearer ' + tok.access_token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const write = await app.request('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'shell_exec', arguments: { mode: 'sync', workspace: 'demo', args: ['echo', 'x'] } } }) });
    expect(write.status).toBe(403);
  });

  it('rejects a spoofed origin and anonymous admin endpoints', async () => {
    const spoof = await app.request('/mcp', { method: 'POST', headers: { origin: 'https://mcp.example.co' }, body: '{}' });
    expect(spoof.status).toBe(403);
    expect((await app.request('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: ['https://gemini.google.com/app'] }) })).status).toBe(401);
    expect((await app.request('/oauth/authorize?client_id=x', {})).status).toBe(401);
  });
});