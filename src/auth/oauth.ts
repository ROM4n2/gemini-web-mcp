import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type Client = { readonly clientId: string; readonly name: string; readonly redirectUris: readonly string[]; readonly secretHash?: string };
export type TokenRecord = { readonly hash: string; readonly clientId: string; readonly scope: string; readonly resource: string; readonly expiresAt: number; readonly family: string; readonly type: 'access' | 'refresh'; readonly graceUntil?: number };
export type AuthCode = { readonly code: string; readonly clientId: string; readonly redirectUri: string; readonly challenge: string; readonly scope: string; readonly resource: string; readonly expiresAt: number };

export class OAuthError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const b64url = (buf: Buffer): string => buf.toString('base64url');

/** Verify PKCE S256 against a stored challenge. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = b64url(createHash('sha256').update(verifier).digest());
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type OAuthStore = ReturnType<typeof createOAuthStore>;

export function createOAuthStore(now: () => number = Date.now) {
  const clients = new Map<string, Client>();
  const codes = new Map<string, AuthCode>();
  const tokens = new Map<string, TokenRecord>();
  return {
    clients,
    codes,
    tokens,
    registerClient(input: { name: string; redirectUris: readonly string[] }): Client {
      if (input.redirectUris.length === 0) throw new OAuthError('invalid_client_metadata', 'redirect_uris required');
      const clientId = `gwm-${randomBytes(9).toString('hex')}`;
      const client: Client = { clientId, name: input.name, redirectUris: [...input.redirectUris] };
      clients.set(clientId, client);
      return client;
    },
    issueCode(input: Omit<AuthCode, 'code' | 'expiresAt'>): string {
      const code = b64url(randomBytes(32));
      codes.set(code, { ...input, code, expiresAt: now() + 300_000 });
      return code;
    },
    consumeCode(input: { code: string; clientId?: string; redirectUri: string; verifier: string; resource: string }): AuthCode {
      const rec = codes.get(input.code);
      if (!rec) throw new OAuthError('invalid_grant', 'unknown code');
      codes.delete(input.code);
      if (rec.expiresAt < now()) throw new OAuthError('invalid_grant', 'code expired');
      // 公共客户端允许省略 client_id（RFC 6749 允许），code 本身已绑定 client
      if (input.clientId && rec.clientId !== input.clientId) throw new OAuthError('invalid_grant', 'client mismatch');
      if (rec.redirectUri !== input.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
      if (rec.resource !== input.resource) throw new OAuthError('invalid_grant', 'resource mismatch');
      if (!verifyPkce(input.verifier, rec.challenge)) throw new OAuthError('invalid_grant', 'pkce verification failed');
      return rec;
    },
    issueToken(input: { clientId: string; scope: string; resource: string; family?: string }): { access: string; refresh: string; expiresIn: number } {
      const family = input.family ?? b64url(randomBytes(12));
      const access = b64url(randomBytes(32));
      const refresh = b64url(randomBytes(32));
      const expiresAt = now() + 3_600_000;
      tokens.set(sha256(access), { hash: sha256(access), clientId: input.clientId, scope: input.scope, resource: input.resource, expiresAt, family, type: 'access' });
      tokens.set(sha256(refresh), { hash: sha256(refresh), clientId: input.clientId, scope: input.scope, resource: input.resource, expiresAt: now() + 30 * 86_400_000, family, type: 'refresh' });
      return { access, refresh, expiresIn: 3600 };
    },
    verifyAccess(token: string, resource: string): TokenRecord {
      const rec = tokens.get(sha256(token));
      if (!rec || rec.type !== 'access') throw new OAuthError('invalid_token', 'unknown token');
      if (rec.expiresAt < now()) throw new OAuthError('invalid_token', 'expired');
      if (rec.resource !== resource && rec.resource !== `${resource}/mcp`) throw new OAuthError('invalid_token', 'resource mismatch');
      return rec;
    },
    hasScope(rec: TokenRecord, scope: 'read' | 'write'): boolean {
      const granted = rec.scope.split(' ');
      if (scope === 'write') return granted.includes('mcp:write');
      return granted.includes('mcp:read') || granted.includes('mcp:write') || granted.includes('mcp:tools');
    },
    revokeFamily(family: string): void {
      for (const [hash, rec] of tokens) if (rec.family === family) tokens.delete(hash);
    },
  };
}

export function protectedResourceMetadata(publicDomain: string) {
  return {
    resource: `${publicDomain}/mcp`,
    authorization_servers: [publicDomain],
    bearer_methods_supported: ['header'],
    scopes_supported: ['mcp:tools', 'mcp:read', 'mcp:write'],
  };
}

export function authorizationServerMetadata(publicDomain: string) {
  return {
    issuer: publicDomain,
    authorization_endpoint: `${publicDomain}/oauth/authorize`,
    token_endpoint: `${publicDomain}/oauth/token`,
    registration_endpoint: `${publicDomain}/oauth/register`,
    revoke_endpoint: `${publicDomain}/oauth/revoke`,
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: ['mcp:tools', 'mcp:read', 'mcp:write'],
  };
}