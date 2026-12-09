import { createHash, scryptSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createContext } from '../src/mcp/tools/context.js';

const PUBLIC = 'https://mcp.example.com';
const PASSWORD = 'rate-limit-pkgzt-fstu';
const salt = randomBytes(16);
const adminHash = 'scrypt:' + salt.toString('hex') + ':' + scryptSync(PASSWORD, salt, 32).toString('hex');
const ctx = createContext({ env: {}, workspacesRoot: '/tmp/ws' });
const app = createApp({ publicDomain: PUBLIC, allowedOrigins: ['https://gemini.google.com'], adminPasswordHash: adminHash, signingSecret: 's'.repeat(40), trustProxy: true, ctx });

const login = (ip: string) => app.request('/admin/login', {
  method: 'POST',
  headers: { 'x-forwarded-for': ip, 'content-type': 'application/json' },
  body: JSON.stringify({ password: 'wrong-password' }),
});

describe('HTTP rate limiting', () => {
  it('returns 429 with Retry-After after the login burst is exhausted', async () => {
    const ip = '203.0.113.7';
    for (let i = 0; i < 5; i += 1) {
      expect((await login(ip)).status).toBe(401);
    }
    const blocked = await login(ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(((await blocked.json()) as { error: string }).error).toBe('rate_limited');
  });

  it('keeps buckets per client IP', async () => {
    const other = await login('198.51.100.9');
    expect(other.status).toBe(401);
  });

  it('limits the token endpoint too', async () => {
    for (let i = 0; i < 5; i += 1) {
      await app.request('/oauth/token', { method: 'POST', headers: { 'x-forwarded-for': '192.0.2.44' }, body: '{}' });
    }
    const blocked = await app.request('/oauth/token', { method: 'POST', headers: { 'x-forwarded-for': '192.0.2.44' }, body: '{}' });
    expect(blocked.status).toBe(429);
  });
});
