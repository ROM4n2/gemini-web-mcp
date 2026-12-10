import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditLog } from '../src/core/auditLog.js';
import { createRunnerApp, SECRET_HEADER } from '../src/runner.js';

const SECRET = 'r'.repeat(48);
const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'gwm-runner-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

const throwingAudit = {
  file: 'unused',
  append: () => { throw new Error('disk full'); },
  prune: () => 0,
};

const makeApp = (overrides: { secret?: string; auditFile?: string; brokenAudit?: boolean; sseKeepAliveMs?: number } = {}) => createRunnerApp({
  env: {},
  workspacesRoot: tempDir(),
  host: '127.0.0.1',
  port: 0,
  ...(overrides.sseKeepAliveMs ? { sseKeepAliveMs: overrides.sseKeepAliveMs } : {}),
  ...(overrides.secret === undefined ? { secret: SECRET } : overrides.secret ? { secret: overrides.secret } : {}),
  ...(overrides.auditFile ? { audit: createAuditLog(overrides.auditFile, Date.now, { maxLines: 100, maxBytes: 100_000, retentionMs: 86_400_000 }) } : {}),
  ...(overrides.brokenAudit ? { audit: throwingAudit } : {}),
});

const rpc = (method: string, params?: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) });

const readFirstChunk = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(value);
};

describe('runner shared-secret gate', () => {
  it('exposes healthz without the secret but says auth is on', async () => {
    const res = await makeApp().request('/healthz');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { auth: boolean }).auth).toBe(true);
  });

  it('serves GET /mcp as an SSE stream so clients can open their event channel', async () => {
    const app = makeApp();
    const res = await app.request('/mcp', { headers: { [SECRET_HEADER]: SECRET, accept: 'text/event-stream' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/event-stream');
    expect(await readFirstChunk(res.body as ReadableStream<Uint8Array>)).toContain(': connected');
  });

  it('keeps the SSE channel alive with periodic comment frames', async () => {
    const app = makeApp({ sseKeepAliveMs: 10 });
    const res = await app.request('/mcp', { headers: { [SECRET_HEADER]: SECRET, accept: 'text/event-stream' } });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const seen: string[] = [];
    for (let i = 0; i < 5 && !seen.some((s) => s.includes(': keep-alive')); i++) {
      const { value } = await reader.read();
      if (value) seen.push(new TextDecoder().decode(value));
    }
    await reader.cancel();
    expect(seen.join('')).toContain(': keep-alive');
  });

  it('rejects GET /mcp without the shared secret', async () => {
    const res = await makeApp().request('/mcp', { headers: { accept: 'text/event-stream' } });
    expect(res.status).toBe(401);
  });

  it('answers unsupported methods with 405 and an Allow header', async () => {
    const res = await makeApp().request('/mcp', { method: 'PUT', headers: { [SECRET_HEADER]: SECRET } });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, POST');
  });

  it('rejects MCP calls without the secret or with a wrong one', async () => {
    const app = makeApp();
    const noHeader = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: rpc('tools/list') });
    expect(noHeader.status).toBe(401);
    const wrong = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', [SECRET_HEADER]: 'nope' }, body: rpc('tools/list') });
    expect(wrong.status).toBe(401);
  });

  it('serves tools/list when the secret matches', async () => {
    const app = makeApp();
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SECRET_HEADER]: SECRET },
      body: rpc('tools/list'),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(7);
  });

  it('works without a secret configured (loopback-only deployments)', async () => {
    const app = makeApp({ secret: '' });
    const res = await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: rpc('tools/list') });
    expect(res.status).toBe(200);
  });

  it('still returns 200 when the audit sink throws (auditing must not break the call)', async () => {
    const app = makeApp({ brokenAudit: true });
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SECRET_HEADER]: SECRET },
      body: rpc('tools/call', { name: 'code_read', arguments: { workspace: 'demo', mode: 'list' } }),
    });
    expect(res.status).toBe(200);
  });

  it('appends one audit line per tools/call and never records the secret', async () => {
    const dir = tempDir();
    const auditFile = join(dir, 'audit.jsonl');
    const app = makeApp({ auditFile });
    await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', [SECRET_HEADER]: SECRET },
      body: rpc('tools/call', { name: 'code_read', arguments: { workspace: 'demo', mode: 'list' } }),
    });
    const raw = readFileSync(auditFile, 'utf8').trim();
    expect(raw.split('\n')).toHaveLength(1);
    const rec = JSON.parse(raw) as { tool: string; ok: boolean; args: string };
    expect(rec.tool).toBe('code_read');
    expect(typeof rec.ok).toBe('boolean');
    expect(raw).not.toContain(SECRET);
  });
});
