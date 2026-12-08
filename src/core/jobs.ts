import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'promoted';
export type Job = {
  readonly id: string;
  readonly workspace: string;
  readonly command: string;
  readonly status: JobStatus;
  readonly exitCode: number | null;
  readonly outputPath: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type JobStore = {
  create(input: { id: string; workspace: string; command: string }): Job;
  update(id: string, patch: Partial<Pick<Job, 'status' | 'exitCode' | 'outputPath'>>): Job | undefined;
  get(id: string): Job | undefined;
  list(limit?: number): Job[];
};

const SQL_CREATE = [
  'CREATE TABLE IF NOT EXISTS jobs (',
  '  id TEXT PRIMARY KEY, workspace TEXT NOT NULL, command TEXT NOT NULL,',
  '  status TEXT NOT NULL, exit_code INTEGER, output_path TEXT,',
  '  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
].join(' ');

export function openJobStore(dbPath: string): JobStore {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(SQL_CREATE);
  const toJob = (r: Record<string, unknown>): Job => ({
    id: String(r.id),
    workspace: String(r.workspace),
    command: String(r.command),
    status: String(r.status) as JobStatus,
    exitCode: r.exit_code === null ? null : Number(r.exit_code),
    outputPath: r.output_path === null ? null : String(r.output_path),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  });
  const store: JobStore = {
    create({ id, workspace, command }) {
      const now = Date.now();
      db.prepare('INSERT INTO jobs (id, workspace, command, status, exit_code, output_path, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, workspace, command, 'queued', null, null, now, now);
      return store.get(id) as Job;
    },
    update(id, patch) {
      const cur = store.get(id);
      if (!cur) return undefined;
      const next = { ...cur, ...patch, updatedAt: Date.now() };
      db.prepare('UPDATE jobs SET status=?, exit_code=?, output_path=?, updated_at=? WHERE id=?')
        .run(next.status, next.exitCode, next.outputPath, next.updatedAt, id);
      return store.get(id);
    },
    get(id) {
      const r = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
      return r ? toJob(r) : undefined;
    },
    list(limit = 20) {
      const rows = db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit) as Record<string, unknown>[];
      return rows.map(toJob);
    },
  };
  return store;
}
