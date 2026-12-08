import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type PlanStatus = 'staged' | 'executed' | 'rolled_back' | 'expired';
export type Plan = {
  readonly id: string;
  readonly workspace: string;
  readonly branch: string;
  readonly summary: string;
  readonly payloadJson: string;
  readonly status: PlanStatus;
  readonly expiresAt: number;
  readonly checkpointId: string | null;
};

export type PlanStore = {
  create(p: { id: string; workspace: string; branch: string; summary: string; payloadJson: string; ttlMs: number }): Plan;
  get(id: string): Plan | undefined;
  setStatus(id: string, status: PlanStatus, checkpointId?: string): Plan | undefined;
};

const SQL = [
  'CREATE TABLE IF NOT EXISTS mutation_plans (',
  '  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, branch TEXT NOT NULL, summary TEXT NOT NULL,',
  '  payload_json TEXT NOT NULL, status TEXT NOT NULL, expires_at INTEGER NOT NULL,',
  '  checkpoint_id TEXT)',
].join(' ');

export function openPlanStore(dbPath: string): PlanStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SQL);
  const toPlan = (r: Record<string, unknown>): Plan => ({
    id: String(r.id), workspace: String(r.workspace), branch: String(r.branch), summary: String(r.summary),
    payloadJson: String(r.payload_json), status: String(r.status) as PlanStatus,
    expiresAt: Number(r.expires_at), checkpointId: r.checkpoint_id === null ? null : String(r.checkpoint_id),
  });
  const store: PlanStore = {
    create({ id, workspace, branch, summary, payloadJson, ttlMs }) {
      db.prepare('INSERT INTO mutation_plans (id, workspace, branch, summary, payload_json, status, expires_at, checkpoint_id) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, workspace, branch, summary, payloadJson, 'staged', Date.now() + ttlMs, null);
      return store.get(id) as Plan;
    },
    get(id) {
      const r = db.prepare('SELECT * FROM mutation_plans WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      return r ? toPlan(r) : undefined;
    },
    setStatus(id, status, checkpointId) {
      const cur = store.get(id);
      if (!cur) return undefined;
      db.prepare('UPDATE mutation_plans SET status=?, checkpoint_id=? WHERE id=?').run(status, checkpointId ?? cur.checkpointId, id);
      return store.get(id);
    },
  };
  return store;
}