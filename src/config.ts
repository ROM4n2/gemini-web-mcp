import { resolve } from 'node:path';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export type Config = {
  readonly port: number;
  readonly host: string;
  readonly publicDomain: string;
  readonly trustedProxy: boolean;
  readonly logLevel: string;
  readonly dataDir: string;
  readonly workspacesDir: string;
  readonly artifactsDir: string;
  readonly oauthSigningSecret: string;
  readonly adminPasswordHash: string;
  readonly ghToken: string;
  readonly allowedOrigins: readonly string[];
  readonly execSyncBudgetMs: number;
  readonly execMaxDurationSec: number;
  readonly upstreamMcpUrl?: string;
  readonly upstreamTimeoutMs: number;
  readonly runnerMode: boolean;
  readonly runnerSharedSecret?: string;
};

const DEFAULT_REDIRECT_HOSTS = 'gemini.google.com,aistudio.google.com,accounts.google.com,localhost,127.0.0.1';

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const runnerModeEarly = (env.MCP_ROLE ?? '').toLowerCase() === 'runner';
  const publicDomain = (env.PUBLIC_DOMAIN ?? (runnerModeEarly ? 'http://127.0.0.1:9000' : '')).trim().replace(/\/$/, '');
  if (!publicDomain) throw new ConfigError('PUBLIC_DOMAIN is required');
  let parsed: URL;
  try {
    parsed = new URL(publicDomain);
  } catch {
    throw new ConfigError('PUBLIC_DOMAIN must be an absolute URL');
  }
  if (parsed.protocol !== 'https:' && (env.NODE_ENV ?? '') === 'production') {
    throw new ConfigError('PUBLIC_DOMAIN must use https in production');
  }

  const signingSecret = (env.OAUTH_SIGNING_SECRET ?? '').trim();
  if (signingSecret.length < 32) throw new ConfigError('OAUTH_SIGNING_SECRET must be >= 32 characters');

  const workspacesDir = normalizeDir(env.WORKSPACES_DIR ?? './workspaces');
  const dataDir = normalizeDir(env.DATA_DIR ?? './data');
  const artifactsDir = normalizeDir(env.ARTIFACTS_DIR ?? './data/artifacts');
  assertNoOverlap(dataDir, workspacesDir, 'DATA_DIR');
  assertNoOverlap(artifactsDir, workspacesDir, 'ARTIFACTS_DIR');

  const production = (env.NODE_ENV ?? '') === 'production';
  const adminPasswordHash = (env.ADMIN_PASSWORD_HASH ?? '').trim();
  if (production && adminPasswordHash.length === 0) {
    throw new ConfigError('ADMIN_PASSWORD_HASH is required in production (admin login is the OAuth consent gate)');
  }

  const runnerMode = runnerModeEarly;
  const runnerSecretRaw = (env.RUNNER_SHARED_SECRET ?? '').trim();
  const runnerSharedSecret = runnerSecretRaw.length >= 32 ? runnerSecretRaw : undefined;
  const upstreamRaw = (env.UPSTREAM_MCP_URL ?? '').trim();
  const upstreamMcpUrl = upstreamRaw ? upstreamRaw.replace(/\/$/, '') : undefined;
  // 转发超时：默认 10 分钟（sync 工具 ≤15s，background 立即返回；publish_changes 的 git push 无上界，故可调）
  const upstreamTimeoutMs = clamp(toInt(env.UPSTREAM_TIMEOUT_MS, 600_000), 1_000, 3_600_000);

  const port = toInt(env.PORT, 8787);
  if (port <= 0 || port > 65535) throw new ConfigError('PORT is out of range');
  // 默认只绑 loopback：网关改 host 网络后若监听 0.0.0.0 会直接暴露公网
  const host = (env.HOST ?? '').trim() || '127.0.0.1';

  const redirectHosts = splitList(env.OAUTH_ALLOWED_REDIRECT_HOSTS ?? DEFAULT_REDIRECT_HOSTS);
  const allowedOrigins = [...new Set([parsed.origin, ...redirectHosts.map((h) => `https://${h}`), 'http://localhost', 'http://127.0.0.1'])];

  return {
    port,
    host,
    publicDomain,
    trustedProxy: toBool(env.TRUST_PROXY),
    logLevel: env.LOG_LEVEL ?? 'info',
    dataDir,
    workspacesDir,
    artifactsDir,
    oauthSigningSecret: signingSecret,
    adminPasswordHash,
    ghToken: (env.GH_TOKEN ?? '').trim(),
    allowedOrigins,
    execSyncBudgetMs: clamp(toInt(env.EXEC_SYNC_BUDGET_MS, 12_000), 500, 15_000),
    execMaxDurationSec: clamp(toInt(env.EXEC_MAX_DURATION_SEC, 300), 5, 3_600),
    runnerMode,
    ...(runnerSharedSecret ? { runnerSharedSecret } : {}),
    upstreamTimeoutMs,
    ...(upstreamMcpUrl ? { upstreamMcpUrl } : {}),
  };
}

function normalizeDir(value: string): string {
  return resolve(value).replace(/\\/g, '/');
}

function assertNoOverlap(a: string, b: string, label: string): void {
  if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) {
    throw new ConfigError(`${label} must not overlap or nest inside WORKSPACES_DIR`);
  }
}

function toInt(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(value: string | undefined): boolean {
  return value === '1' || value?.toLowerCase() === 'true';
}

function splitList(value: string): string[] {
  return value.split(',').map((v) => v.trim()).filter((v) => v.length > 0);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}