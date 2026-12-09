import Database from 'better-sqlite3';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createOAuthStore, type AuthCode, type Client, type OAuthStore, type TokenRecord,
} from './oauth.js';

/**
 * 持久化的 OAuth 存储：内存 Map 为读路径事实源，任何写操作（含抛错前的内存变更）都在
 * finally 中整表落盘，因此“检测到重放→吊销家族”这类抛错路径同样会持久化。
 * 清理不变式：只删除 expiresAt < now 的记录，绝不提前删除墓碑（见 ADR 0003 Known limitations 2）。
 */

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, secret_hash TEXT)',
  'CREATE TABLE IF NOT EXISTS oauth_codes (code TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS oauth_tokens (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scope TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL, family TEXT NOT NULL, type TEXT NOT NULL, consumed_at INTEGER)',
];

export function openOAuthDb(dbPath: string) {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try { chmodSync(dbPath, 0o600); } catch { /* Windows/ACL 环境忽略；仅存哈希 */ }
    db.pragma('journal_mode = WAL');
    for (const sql of SCHEMA) db.exec(sql);
    return db;
  }
  const memory = new Database(dbPath);
  memory.pragma('journal_mode = MEMORY');
  for (const sql of SCHEMA) memory.exec(sql);
  return memory;
}

type Db = ReturnType<typeof openOAuthDb>;

type TokenRow = {
  hash: string; client_id: string; scope: string; resource: string;
  expires_at: number; family: string; type: string; consumed_at: number | null;
};

export function loadState(db: Db, now: () => number): { clients: Map<string, Client>; codes: Map<string, AuthCode>; tokens: Map<string, TokenRecord> } {
  const clients = new Map<string, Client>();
  for (const row of db.prepare('SELECT * FROM oauth_clients').all() as Record<string, unknown>[]) {
    const clientId = String(row.client_id);
    clients.set(clientId, {
      clientId, name: String(row.name), redirectUris: JSON.parse(String(row.redirect_uris)) as string[],
      ...(row.secret_hash ? { secretHash: String(row.secret_hash) } : {}),
    });
  }
  const codes = new Map<string, AuthCode>();
  for (const row of db.prepare('SELECT * FROM oauth_codes WHERE expires_at >= ?').all(now()) as Record<string, unknown>[]) {
    const code = String(row.code);
    codes.set(code, {
      code, clientId: String(row.client_id), redirectUri: String(row.redirect_uri), challenge: String(row.challenge),
      scope: String(row.scope), resource: String(row.resource), expiresAt: Number(row.expires_at),
    });
  }
  const tokens = new Map<string, TokenRecord>();
  for (const row of db.prepare('SELECT * FROM oauth_tokens WHERE expires_at >= ?').all(now()) as TokenRow[]) {
    tokens.set(row.hash, {
      hash: row.hash, clientId: row.client_id, scope: row.scope, resource: row.resource,
      expiresAt: Number(row.expires_at), family: row.family, type: row.type === 'refresh' ? 'refresh' : 'access',
      ...(row.consumed_at === null ? {} : { consumedAt: Number(row.consumed_at) }),
    });
  }
  return { clients, codes, tokens };
}

export function createPersistentOAuthStore(dbPath: string, now: () => number = Date.now): OAuthStore & { readonly dbPath: string; close(): void } {
  const db = openOAuthDb(dbPath);
  const inner = createOAuthStore(now, loadState(db, now));
  let closed = false;

  const replaceAll = db.transaction(() => {
    db.prepare('DELETE FROM oauth_clients').run();
    db.prepare('DELETE FROM oauth_codes').run();
    db.prepare('DELETE FROM oauth_tokens').run();
    const insClient = db.prepare('INSERT INTO oauth_clients (client_id, name, redirect_uris, secret_hash) VALUES (?, ?, ?, ?)');
    for (const c of inner.clients.values()) insClient.run(c.clientId, c.name, JSON.stringify(c.redirectUris), c.secretHash ?? null);
    const insCode = db.prepare('INSERT INTO oauth_codes (code, client_id, redirect_uri, challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (const c of inner.codes.values()) insCode.run(c.code, c.clientId, c.redirectUri, c.challenge, c.scope, c.resource, c.expiresAt);
    const insToken = db.prepare('INSERT INTO oauth_tokens (hash, client_id, scope, resource, expires_at, family, type, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const t of inner.tokens.values()) insToken.run(t.hash, t.clientId, t.scope, t.resource, t.expiresAt, t.family, t.type, t.consumedAt ?? null);
  });

  const pruneExpired = (): void => {
    const cutoff = now();
    for (const [hash, rec] of inner.tokens) if (rec.expiresAt < cutoff) inner.tokens.delete(hash);
    for (const [code, rec] of inner.codes) if (rec.expiresAt < cutoff) inner.codes.delete(code);
  };

  /** 落盘；失败时以磁盘为准重新载入内存，保证内存与磁盘不分叉。 */
  const persist = (): void => {
    pruneExpired();
    try {
      replaceAll();
    } catch (err) {
      const reloaded = loadState(db, now);
      inner.clients.clear(); for (const [k, v] of reloaded.clients) inner.clients.set(k, v);
      inner.codes.clear(); for (const [k, v] of reloaded.codes) inner.codes.set(k, v);
      inner.tokens.clear(); for (const [k, v] of reloaded.tokens) inner.tokens.set(k, v);
      throw err;
    }
  };

  const guard = (): void => {
    if (closed) throw new Error('persistent OAuth store is closed');
  };

  return {
    ...inner,
    dbPath,
    registerClient: (input) => { guard(); try { return inner.registerClient(input); } finally { persist(); } },
    issueCode: (input) => { guard(); try { return inner.issueCode(input); } finally { persist(); } },
    consumeCode: (input) => { guard(); try { return inner.consumeCode(input); } finally { persist(); } },
    exchangeCode: (input) => { guard(); try { return inner.exchangeCode(input); } finally { persist(); } },
    issueToken: (input) => { guard(); try { return inner.issueToken(input); } finally { persist(); } },
    consumeRefresh: (input) => { guard(); try { return inner.consumeRefresh(input); } finally { persist(); } },
    revokeFamily: (family) => { guard(); inner.revokeFamily(family); persist(); },
    close: () => { closed = true; db.close(); },
  };
}
