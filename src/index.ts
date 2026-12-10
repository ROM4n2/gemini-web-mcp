import { serve } from '@hono/node-server';
import { join } from 'node:path';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createPersistentOAuthStore } from './auth/store.js';
import { createContext } from './mcp/tools/context.js';

const cfg = loadConfig(process.env);
const ctx = createContext({ env: process.env as Record<string, string | undefined>, workspacesRoot: cfg.workspacesDir, protectedBranches: ['main', 'master', 'trunk'] });
const store = createPersistentOAuthStore(join(cfg.dataDir, 'oauth.db'));
const deps = { publicDomain: cfg.publicDomain, allowedOrigins: cfg.allowedOrigins, adminPasswordHash: cfg.adminPasswordHash, signingSecret: cfg.oauthSigningSecret, trustProxy: cfg.trustedProxy, upstreamTimeoutMs: cfg.upstreamTimeoutMs, ...(cfg.runnerSharedSecret ? { runnerSharedSecret: cfg.runnerSharedSecret } : {}), ctx, store } as Parameters<typeof createApp>[0];
const app = createApp(cfg.upstreamMcpUrl ? { ...deps, upstreamMcpUrl: cfg.upstreamMcpUrl } : deps);

serve({ fetch: app.fetch, port: cfg.port, hostname: cfg.host }, (info) => {
  console.log(`[${new Date().toISOString()}] listening on ${cfg.host}:${info.port} (public ${cfg.publicDomain}, oauth store ${store.dbPath})`);
});
