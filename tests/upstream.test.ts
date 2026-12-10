import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { b64url } from '../src/auth/oauth.js';
import { createContext } from '../src/mcp/tools/context.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'upstream-password-for-tests';
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const BIG = { adminLoginPerMinute: 1000, adminLoginBurst: 1000, oauthRegisterPerMinute: 1000, oauthRegisterBurst: 1000, oauthTokenPerMinute: 1000, oauthTokenBurst: 1000, mcpPerMinute: 1000, mcpBurst: 1000 };
const scryptHash = (password: string): string => {
  const salt = randomBytes(16);
  return 'scrypt:' + salt.toString('hex') + ':' + scryptSync(password, salt, 32).toString('hex');
};
const base = { publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: '', signingSecret: 's'.repeat(40), ctx, limits: BIG };

type Upstream = { url: string; close(): Promise<void> };
const startUpstream = async (handler: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<Upstream> => {
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += String(chunk); });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  return { url: 'http://127.0.0.1:' + port, close: () => new Promise<void>((resolve) => srv.close(() => resolve())) };
};

const accessToken = async (target: ReturnType<typeof createApp>): Promise<string> => {
  const reg = await target.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const login = await target.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  const cookie = ((login.headers.get('set-cookie') ?? '').split(';')[0]) ?? '';
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: 'https://gemini.google.com/app', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp:read' });
  const auth = await target.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  const code = new URL(auth.headers.get('location') ?? 'https://x/').searchParams.get('code') ?? '';
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: PUBLIC + '/mcp' });
  const tok = (await (await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() })).json()) as { access_token: string };
  return tok.access_token;
};

const served: Upstream[] = [];
afterEach(async () => { while (served.length > 0) await (served.pop() as Upstream).close(); });

describe('gateway upstream proxy mode', () => {
  it('keeps serving locally when no upstream is configured', async () => {
    const app = createApp(base);
    const res = await app.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer x' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('forwards an authenticated call and passes session/accept headers through', async () => {
    const seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string } = { method: '', url: '', headers: {}, body: '' };
    const upstream = await startUpstream((req, body, res) => {
      seen.method = req.method ?? '';
      seen.url = req.url ?? '';
      seen.headers = req.headers;
      seen.body = body;
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'upstream-session-1' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }));
    });
    served.push(upstream);

    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url, runnerSharedSecret: 'shared-secret-for-tests' });
    const token = await accessToken(app);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': 'client-session-9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/mcp');
    expect(seen.headers['mcp-session-id']).toBe('client-session-9');
    expect(seen.headers.accept).toContain('application/json');
    expect(seen.headers.authorization).toBeUndefined();
    expect(seen.headers['x-gwm-runner-secret']).toBe('shared-secret-for-tests');
    expect(res.headers.get('mcp-session-id')).toBe('upstream-session-1');
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(JSON.parse(seen.body).method).toBe('tools/list');
  });

  it('requires a bearer token on GET /mcp too (GET reaches the runner as well)', async () => {
    const upstream = await startUpstream((_req, _body, res) => res.end('ok'));
    served.push(upstream);
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url });
    const anon = await app.request('/mcp', { method: 'GET', headers: { accept: 'text/event-stream' } });
    expect(anon.status).toBe(401);
    const spoofed = await app.request('/mcp', { method: 'GET', headers: { accept: 'text/event-stream', authorization: 'Bearer not-a-token' } });
    expect(spoofed.status).toBe(401);
  });

  it('propagates an upstream error status and body unchanged', async () => {
    const upstream = await startUpstream((_req, _body, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'bad request' } }));
    });
    served.push(upstream);
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url });
    const token = await accessToken(app);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe('bad request');
  });

  it('answers 504 when the runner stalls past the deadline', async () => {
    const upstream = await startUpstream(() => { /* 故意不响应 */ });
    served.push(upstream);
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url, upstreamTimeoutMs: 80 });
    const token = await accessToken(app);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(504);
    expect(((await res.json()) as { error: string }).error).toBe('upstream_timeout');
  });

  it('maps a mid-body tunnel failure to 502 instead of a bare 500', async () => {
    const upstream = await startUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"jsonrpc":"2.0","id":1,');
      setTimeout(() => res.destroy(), 10);
    });
    served.push(upstream);
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url });
    const token = await accessToken(app);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe('upstream_unreachable');
  });

  it('streams GET /mcp responses through instead of buffering them', async () => {
    const upstream = await startUpstream((_req, _body, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sse-1' });
      res.write('event: message\ndata: {"jsonrpc":"2.0","id":1}\n\n');
      res.end();
    });
    served.push(upstream);
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: upstream.url });
    const token = await accessToken(app);
    const res = await app.request('/mcp', { method: 'GET', headers: { accept: 'text/event-stream', authorization: 'Bearer ' + token } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('mcp-session-id')).toBe('sse-1');
    expect(await res.text()).toContain('event: message');
  });

  it('answers 502 with the root cause when the runner is unreachable', async () => {
    const dead = await startUpstream((_req, _body, res) => res.end());
    await dead.close(); // 端口已释放 → 连接被拒（真实 ECONNREFUSED 路径）
    const app = createApp({ ...base, adminPasswordHash: scryptHash(PASSWORD), upstreamMcpUrl: dead.url });
    const token = await accessToken(app);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: string; detail: string };
    expect(body.error).toBe('upstream_unreachable');
    expect(body.detail.length).toBeGreaterThan(0);
  });
});
