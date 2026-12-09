import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { b64url } from '../src/auth/oauth.js';
import { createPersistentOAuthStore } from '../src/auth/store.js';
import { createContext } from '../src/mcp/tools/context.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'persisted-password-for-tests';
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const BIG = { adminLoginPerMinute: 1000, adminLoginBurst: 1000, oauthRegisterPerMinute: 1000, oauthRegisterBurst: 1000, oauthTokenPerMinute: 1000, oauthTokenBurst: 1000, mcpPerMinute: 1000, mcpBurst: 1000 };
const scryptHash = (password: string): string => {
  const salt = randomBytes(16);
  return 'scrypt:' + salt.toString('hex') + ':' + scryptSync(password, salt, 32).toString('hex');
};

const dirs: string[] = [];
const tempDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'gwm-oauth-'));
  dirs.push(dir);
  return join(dir, 'oauth.db');
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

type TestApp = ReturnType<typeof createApp>;
const makeApp = (store: ReturnType<typeof createPersistentOAuthStore>): TestApp => createApp({
  publicDomain: PUBLIC,
  allowedOrigins: ['https://gemini.google.com'],
  adminPasswordHash: scryptHash(PASSWORD),
  signingSecret: 's'.repeat(40),
  ctx,
  limits: BIG,
  store,
});

const getRefresh = async (target: TestApp): Promise<{ clientId: string; access: string; refresh: string }> => {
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
  const tok = (await (await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() })).json()) as { access_token: string; refresh_token: string };
  return { clientId, access: tok.access_token, refresh: tok.refresh_token };
};

const authorizeOnly = async (target: TestApp): Promise<{ clientId: string; code: string; verifier: string; redirectUri: string }> => {
  const reg = await target.request('/oauth/register', { method: 'POST', body: JSON.stringify({ client_name: 'gemini', redirect_uris: ['https://gemini.google.com/app'] }) });
  const clientId = ((await reg.json()) as { client_id: string }).client_id;
  const login = await target.request('/admin/login', { method: 'POST', body: JSON.stringify({ password: PASSWORD }) });
  const cookie = ((login.headers.get('set-cookie') ?? '').split(';')[0]) ?? '';
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: 'https://gemini.google.com/app', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's', scope: 'mcp:read' });
  const auth = await target.request('/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  const code = new URL(auth.headers.get('location') ?? 'https://x/').searchParams.get('code') ?? '';
  return { clientId, code, verifier, redirectUri: 'https://gemini.google.com/app' };
};

const redeem = async (target: TestApp, input: { clientId: string; code: string; verifier: string; redirectUri: string }) => {
  const form = new URLSearchParams({ grant_type: 'authorization_code', code: input.code, client_id: input.clientId, redirect_uri: input.redirectUri, code_verifier: input.verifier, resource: PUBLIC + '/mcp' });
  const res = await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const rotate = async (target: TestApp, refreshToken: string) => {
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken });
  const res = await target.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

const mcpStatus = async (target: TestApp, access: string): Promise<number> => {
  const res = await target.request('/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + access, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  return res.status;
};

describe('persistent OAuth store (DATA_DIR/oauth.db)', () => {
  it('keeps a refresh token usable across a restart', async () => {
    const dbPath = tempDb();
    const clock = { now: 1_900_000_000_000 };
    const first = createPersistentOAuthStore(dbPath, () => clock.now);
    const issued = await getRefresh(makeApp(first));
    first.close();

    const second = createPersistentOAuthStore(dbPath, () => clock.now);
    const rotated = await rotate(makeApp(second), issued.refresh);
    expect(rotated.status).toBe(200);
    expect(rotated.body.refresh_token).not.toBe(issued.refresh);
    second.close();
  });

  it('still detects a replayed refresh token after a restart', async () => {
    const dbPath = tempDb();
    const clock = { now: 1_900_000_000_000 };
    const first = createPersistentOAuthStore(dbPath, () => clock.now);
    const app1 = makeApp(first);
    const issued = await getRefresh(app1);
    const rotated = await rotate(app1, issued.refresh);
    expect(rotated.status).toBe(200);
    first.close();

    clock.now += 31_000;
    const second = createPersistentOAuthStore(dbPath, () => clock.now);
    const app2 = makeApp(second);
    const replay = await rotate(app2, issued.refresh);
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(await mcpStatus(app2, String(rotated.body.access_token))).toBe(401);
    second.close();

    // 吊销必须已落盘：再开一次库，家族仍是死的（否则容器重建后泄露的家族复活）
    const third = createPersistentOAuthStore(dbPath, () => clock.now);
    expect(third.tokens.size).toBe(0);
    expect(await mcpStatus(makeApp(third), String(rotated.body.access_token))).toBe(401);
    expect((await rotate(makeApp(third), String(rotated.body.refresh_token))).status).toBe(400);
    third.close();
  });

  it('does not burn the authorization code on a failed PKCE attempt', async () => {
    const dbPath = tempDb();
    const clock = { now: 1_900_000_000_000 };
    const first = createPersistentOAuthStore(dbPath, () => clock.now);
    const app1 = makeApp(first);
    const grant = await authorizeOnly(app1);
    const bad = await redeem(app1, { ...grant, verifier: b64url(randomBytes(48)) });
    expect(bad.status).toBe(400);
    first.close();

    // 重启后该 code 仍应可用；若“先删后验”，内存已删而磁盘仍在，重启会复活成一次性语义被破坏
    const second = createPersistentOAuthStore(dbPath, () => clock.now);
    const ok = await redeem(makeApp(second), grant);
    expect(ok.status).toBe(200);
    const again = await redeem(makeApp(second), grant);
    expect(again.status).toBe(400);
    second.close();
  });

  it('keeps a family revocation across a restart', async () => {
    const dbPath = tempDb();
    const clock = { now: 1_900_000_000_000 };
    const first = createPersistentOAuthStore(dbPath, () => clock.now);
    const app1 = makeApp(first);
    const issued = await getRefresh(app1);
    const rotated = await rotate(app1, issued.refresh);
    await app1.request('/oauth/revoke', { method: 'POST', body: JSON.stringify({ token: String(rotated.body.refresh_token) }) });
    first.close();

    const second = createPersistentOAuthStore(dbPath, () => clock.now);
    const app2 = makeApp(second);
    expect(await mcpStatus(app2, String(rotated.body.access_token))).toBe(401);
    expect(second.tokens.size).toBe(0);
    second.close();
  });

  it('prunes expired rows but never drops a live tombstone', async () => {
    const dbPath = tempDb();
    const clock = { now: 1_900_000_000_000 };
    const first = createPersistentOAuthStore(dbPath, () => clock.now);
    const issued = await getRefresh(makeApp(first));
    await rotate(makeApp(first), issued.refresh);
    expect(first.tokens.size).toBe(4);
    first.close();

    clock.now += 60_000;
    const second = createPersistentOAuthStore(dbPath, () => clock.now);
    expect(second.tokens.size).toBe(4);
    const stillThere = await rotate(makeApp(second), issued.refresh);
    expect(stillThere.body.error).toBe('invalid_grant');
    second.close();

    clock.now += 31 * 86_400_000;
    const third = createPersistentOAuthStore(dbPath, () => clock.now);
    expect(third.tokens.size).toBe(0);
    third.close();
  });
});
