import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type Client = { readonly clientId: string; readonly name: string; readonly redirectUris: readonly string[]; readonly secretHash?: string };
export type TokenRecord = { readonly hash: string; readonly clientId: string; readonly scope: string; readonly resource: string; readonly expiresAt: number; readonly family: string; readonly type: 'access' | 'refresh'; readonly graceUntil?: number; readonly consumedAt?: number };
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

const REFRESH_GRACE_MS = 30_000;
const REFRESH_TTL_MS = 30 * 86_400_000;

export type OAuthStoreSeed = {
  readonly clients?: Map<string, Client>;
  readonly codes?: Map<string, AuthCode>;
  readonly tokens?: Map<string, TokenRecord>;
};

export function createOAuthStore(now: () => number = Date.now, seed: OAuthStoreSeed = {}) {
  const clients = seed.clients ?? new Map<string, Client>();
  const codes = seed.codes ?? new Map<string, AuthCode>();
  const tokens = seed.tokens ?? new Map<string, TokenRecord>();
  const revokeFamily = (family: string): void => {
    for (const [hash, rec] of tokens) if (rec.family === family) tokens.delete(hash);
  };
  const issuePair = (input: { clientId: string; scope: string; resource: string; family?: string }): { access: string; refresh: string; expiresIn: number } => {
    const family = input.family ?? b64url(randomBytes(12));
    const access = b64url(randomBytes(32));
    const refresh = b64url(randomBytes(32));
    tokens.set(sha256(access), { hash: sha256(access), clientId: input.clientId, scope: input.scope, resource: input.resource, expiresAt: now() + 3_600_000, family, type: 'access' });
    tokens.set(sha256(refresh), { hash: sha256(refresh), clientId: input.clientId, scope: input.scope, resource: input.resource, expiresAt: now() + REFRESH_TTL_MS, family, type: 'refresh' });
    return { access, refresh, expiresIn: 3600 };
  };
  const registerClient = (input: { name: string; redirectUris: readonly string[]; clientId?: string }): Client => {
    if (input.redirectUris.length === 0) throw new OAuthError('invalid_client_metadata', 'redirect_uris required');
    if (input.clientId !== undefined && !/^[A-Za-z0-9._~-]{8,64}$/.test(input.clientId)) {
      throw new OAuthError('invalid_client_metadata', 'client_id has an unexpected shape');
    }
    const clientId = input.clientId ?? `gwm-${randomBytes(9).toString('hex')}`;
    const client: Client = { clientId, name: input.name, redirectUris: [...input.redirectUris] };
    clients.set(clientId, client);
    return client;
  };
  const issueCode = (input: Omit<AuthCode, 'code' | 'expiresAt'>): string => {
    const code = b64url(randomBytes(32));
    codes.set(code, { ...input, code, expiresAt: now() + 300_000 });
    return code;
  };
  /** 只有在成功兑换时才消费 code（失败不烧码，避免“内存已删/磁盘仍在”的重启复活，见 ADR 0003）。 */
  const consumeCode = (input: { code: string; clientId?: string; redirectUri: string; verifier: string; resource: string }): AuthCode => {
    const rec = codes.get(input.code);
    if (!rec) throw new OAuthError('invalid_grant', 'unknown code');
    if (rec.expiresAt < now()) {
      codes.delete(input.code);
      throw new OAuthError('invalid_grant', 'code expired');
    }
    // 公共客户端允许省略 client_id（RFC 6749 允许），code 本身已绑定 client
    if (input.clientId && rec.clientId !== input.clientId) throw new OAuthError('invalid_grant', 'client mismatch');
    if (rec.redirectUri !== input.redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
    if (rec.resource !== input.resource) throw new OAuthError('invalid_grant', 'resource mismatch');
    if (!verifyPkce(input.verifier, rec.challenge)) throw new OAuthError('invalid_grant', 'pkce verification failed');
    codes.delete(input.code);
    return rec;
  };
  const exchangeCode = (input: { code: string; clientId?: string; redirectUri: string; verifier: string; resource: string }): { access: string; refresh: string; expiresIn: number; scope: string } => {
    const rec = consumeCode(input);
    const issued = issuePair({ clientId: rec.clientId, scope: rec.scope, resource: rec.resource });
    return { ...issued, scope: rec.scope };
  };
  return {
    clients,
    codes,
    tokens,
    registerClient,
    issueCode,
    consumeCode,
    exchangeCode,
    issueToken: issuePair,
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
    /**
     * RFC 6749 §6 refresh grant; RFC 9700 §2.2.2 requires rotation for public clients (§4.14 mechanics).
     * A consumed refresh token is kept as a tombstone so replay can be detected; replay inside the
     * grace window is treated as a client retry (no family revocation), replay after it revokes the family.
     */
    consumeRefresh(input: { token: string; clientId?: string; resource?: string }): { access: string; refresh: string; expiresIn: number; scope: string } {
      const rec = tokens.get(sha256(input.token));
      if (!rec || rec.type !== 'refresh') throw new OAuthError('invalid_grant', 'unknown refresh token');
      if (rec.expiresAt < now()) throw new OAuthError('invalid_grant', 'refresh token expired');
      if (input.clientId && rec.clientId !== input.clientId) throw new OAuthError('invalid_grant', 'client mismatch');
      if (input.resource && rec.resource !== input.resource) throw new OAuthError('invalid_grant', 'resource mismatch');
      if (rec.consumedAt !== undefined) {
        if (now() - rec.consumedAt <= REFRESH_GRACE_MS) throw new OAuthError('invalid_grant', 'refresh token already rotated');
        revokeFamily(rec.family);
        throw new OAuthError('invalid_grant', 'refresh token reuse detected');
      }
      const rotated = issuePair({ clientId: rec.clientId, scope: rec.scope, resource: rec.resource, family: rec.family });
      tokens.set(rec.hash, { ...rec, consumedAt: now() });
      return { access: rotated.access, refresh: rotated.refresh, expiresIn: rotated.expiresIn, scope: rec.scope };
    },
    revokeFamily,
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
    // Gemini 的 Connected Apps 要求 response_types_supported 明确包含 "code"，
    // 缺失会导致其平台按别的（Google 内部）流程处理，回调随后在 relay 处失败。
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    scopes_supported: ['mcp:tools', 'mcp:read', 'mcp:write'],
  };
}