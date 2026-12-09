import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createContext } from './mcp/tools/context.js';

const cfg = loadConfig(process.env);
const ctx = createContext({ env: process.env as Record<string, string | undefined>, workspacesRoot: cfg.workspacesDir, protectedBranches: ['main', 'master', 'trunk'] });
const deps = { publicDomain: cfg.publicDomain, allowedOrigins: cfg.allowedOrigins, adminPasswordHash: cfg.adminPasswordHash, signingSecret: cfg.oauthSigningSecret, trustProxy: cfg.trustedProxy, ctx } as Parameters<typeof createApp>[0];
const app = createApp(cfg.upstreamMcpUrl ? { ...deps, upstreamMcpUrl: cfg.upstreamMcpUrl } : deps);

serve({ fetch: app.fetch, port: cfg.port, hostname: '0.0.0.0' }, (info) => {
  console.log(`[${new Date().toISOString()}] listening on :${info.port} (public ${cfg.publicDomain})`);
});