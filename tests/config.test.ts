import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const base = {
  PUBLIC_DOMAIN: 'https://mcp.example.com',
  OAUTH_SIGNING_SECRET: 'x'.repeat(32),
  WORKSPACES_DIR: './workspaces',
  DATA_DIR: './data',
};

it('parses a valid configuration', () => {
  const cfg = loadConfig(base as any);
  expect(cfg.port).toBe(8787);
  expect(cfg.publicDomain).toBe('https://mcp.example.com');
  expect(cfg.allowedOrigins).toContain('https://gemini.google.com');
});

it('fails closed without a signing secret', () => {
  expect(() => loadConfig({ ...base, OAUTH_SIGNING_SECRET: '' } as any)).toThrow(ConfigError);
});

it('fails closed when DATA_DIR and WORKSPACES_DIR overlap', () => {
  for (const dataDir of ['./workspaces/data', './workspaces', './data/../workspaces/x']) {
    expect(() => loadConfig({ ...base, DATA_DIR: dataDir } as any)).toThrow(ConfigError);
  }
  expect(() => loadConfig({ ...base, DATA_DIR: './workspaces-typo' } as any)).not.toThrow();
});

it('rejects a non-https public domain in production', () => {
  expect(() => loadConfig({ ...base, PUBLIC_DOMAIN: 'http://mcp.example.com', NODE_ENV: 'production' } as any))
    .toThrow(ConfigError);
});

it('requires a token budget sized secret', () => {
  expect(() => loadConfig({ ...base, OAUTH_SIGNING_SECRET: 'short' } as any)).toThrow(ConfigError);
});
it('requires ADMIN_PASSWORD_HASH in production (fail-closed)', () => {
  expect(() => loadConfig({ ...base, NODE_ENV: 'production' } as any)).toThrow(ConfigError);
  expect(() => loadConfig({ ...base, NODE_ENV: 'production', ADMIN_PASSWORD_HASH: 'scrypt:' + 'a'.repeat(32) + ':' + 'b'.repeat(64) } as any)).not.toThrow();
});

it('binds loopback by default and honours an explicit HOST', () => {
  expect(loadConfig({ ...base } as any).host).toBe('127.0.0.1');
  expect(loadConfig({ ...base, HOST: '0.0.0.0' } as any).host).toBe('0.0.0.0');
  expect(loadConfig({ ...base, HOST: '  ' } as any).host).toBe('127.0.0.1');
});

it('defaults the upstream timeout and clamps overrides', () => {
  expect(loadConfig({ ...base } as any).upstreamTimeoutMs).toBe(600_000);
  expect(loadConfig({ ...base, UPSTREAM_TIMEOUT_MS: '50' } as any).upstreamTimeoutMs).toBe(1_000);
  expect(loadConfig({ ...base, UPSTREAM_TIMEOUT_MS: '7200000' } as any).upstreamTimeoutMs).toBe(3_600_000);
  expect(loadConfig({ ...base, UPSTREAM_TIMEOUT_MS: '120000' } as any).upstreamTimeoutMs).toBe(120_000);
});
