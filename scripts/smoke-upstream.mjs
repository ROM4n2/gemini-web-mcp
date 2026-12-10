#!/usr/bin/env node
/**
 * 端到端冒烟：网关 → (可选) 本机 runner。
 * 用法：
 *   GWM_BASE_URL=https://mcp.<domain> GWM_ADMIN_PASSWORD=... node scripts/smoke-upstream.mjs
 * 退出码 0 表示整条链路（发现→DCR→授权→token→tools/list→tools/call→refresh）全通。
 */
import { createHash, randomBytes } from 'node:crypto';

const base = (process.env.GWM_BASE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const password = process.env.GWM_ADMIN_PASSWORD ?? '';
const scope = process.env.GWM_SCOPE ?? 'mcp:write';
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const failures = [];
const ok = (label, extra = '') => console.log('PASS ' + label + (extra ? ' — ' + extra : ''));
const bad = (label, detail) => { failures.push(label + ': ' + detail); console.log('FAIL ' + label + ' — ' + detail); };

const json = async (path, init) => {
  const res = await fetch(base + path, init);
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
};

const main = async () => {
  const health = await json('/healthz');
  health.status === 200 ? ok('healthz') : bad('healthz', 'status ' + health.status);

  const meta = await json('/.well-known/oauth-authorization-server');
  const grants = meta.body?.grant_types_supported ?? [];
  grants.includes('refresh_token') ? ok('metadata advertises refresh_token') : bad('metadata', JSON.stringify(grants));

  const reg = await json('/oauth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'smoke', redirect_uris: ['https://gemini.google.com/app'] }),
  });
  const clientId = reg.body?.client_id;
  clientId ? ok('dynamic client registration') : bad('register', 'status ' + reg.status);

  if (!password) { bad('admin login', 'GWM_ADMIN_PASSWORD is required'); return; }
  const login = await fetch(base + '/admin/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  login.status === 200 ? ok('admin login') : bad('admin login', 'status ' + login.status);

  const verifier = b64u(randomBytes(48));
  const challenge = b64u(createHash('sha256').update(verifier).digest());
  const q = new URLSearchParams({
    client_id: clientId, redirect_uri: 'https://gemini.google.com/app', response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state: 'smoke', scope,
  });
  const auth = await fetch(base + '/oauth/authorize?' + q.toString(), { headers: { cookie }, redirect: 'manual' });
  const code = auth.status === 302 ? new URL(auth.headers.get('location')).searchParams.get('code') : '';
  code ? ok('authorize issues code') : bad('authorize', 'status ' + auth.status);

  const exchange = await json('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: clientId,
      redirect_uri: 'https://gemini.google.com/app', code_verifier: verifier, resource: base + '/mcp',
    }).toString(),
  });
  const access = exchange.body?.access_token;
  const refresh = exchange.body?.refresh_token;
  exchange.status === 200 && access ? ok('token exchange') : bad('token', 'status ' + exchange.status + ' ' + JSON.stringify(exchange.body));

  const callMcp = async (token, payload) => {
    const res = await fetch(base + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  const list = await callMcp(access, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  const toolCount = list.body?.result?.tools?.length ?? 0;
  list.status === 200 && toolCount === 7 ? ok('tools/list', toolCount + ' tools') : bad('tools/list', 'status ' + list.status + ' tools ' + toolCount);

  const call = await callMcp(access, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'workspace_sync', arguments: { action: 'list' } } });
  call.status === 200 && !call.body?.result?.isError
    ? ok('tools/call workspace_sync')
    : bad('tools/call', 'status ' + call.status + ' ' + JSON.stringify(call.body).slice(0, 240));

  const rotated = await json('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: clientId }).toString(),
  });
  rotated.status === 200 && rotated.body?.access_token ? ok('refresh rotation') : bad('refresh', 'status ' + rotated.status + ' ' + JSON.stringify(rotated.body));

  const after = await callMcp(rotated.body?.access_token, { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  after.status === 200 ? ok('tools/list with rotated access token') : bad('rotated access', 'status ' + after.status);
};

await main().catch((err) => bad('unexpected', err?.stack ?? String(err)));
if (failures.length > 0) {
  console.error('\nSMOKE FAILED (' + failures.length + ')');
  process.exit(1);
}
console.log('\nSMOKE PASSED');
