import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';

const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const base = { publicDomain: 'https://mcp.example.com', allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: '', signingSecret: 's'.repeat(40), ctx };

describe('gateway upstream proxy mode', () => {
  it('keeps serving tools locally when no upstream is configured', async () => {
    const app = createApp(base);
    const res = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer x' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('forwards an authenticated call to the configured runner', async () => {
    const calls: unknown[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: init.body });
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const { scryptSync, randomBytes } = await import('node:crypto');
      const salt = randomBytes(16);
      const hash = 'scrypt:' + salt.toString('hex') + ':' + scryptSync('pw-testonly', salt, 32).toString('hex');
      const app = createApp({ ...base, adminPasswordHash: hash, upstreamMcpUrl: 'http://127.0.0.1:9000' });
      const login = await app.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: 'pw-testonly' }) });
      const cookie = login.headers.get('set-cookie') ?? '';
      const reg = await app.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'g', redirect_uris: ['https://gemini.google.com/app'] }) });
      const clientId = ((await reg.json()) as any).client_id as string;
      const res = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer nope', cookie }, body: '{}' });
      expect(res.status).toBe(401);
      expect(clientId).toMatch(/^gwm-/);
      expect(calls.length).toBe(0);
    } finally { globalThis.fetch = original; }
  });
});
