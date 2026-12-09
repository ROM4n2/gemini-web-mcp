import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { git } from './execRunner.js';

const REF_PREFIX = 'refs/mcp-checkpoints/';

export type Checkpoint = { readonly id: string; readonly tree: string };

/**
 * Non-destructive working-tree snapshot: stash the index aside, tree-ify the whole worktree,
 * write a commit object that no branch points to, and park it under refs/mcp-checkpoints/<id>.
 * HEAD is never moved.
 */
export async function createCheckpoint(repo: string, reason: string): Promise<Checkpoint> {
  const id = `cp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const tempIndex = join(repo, '.git', `mcp-index-${id}`);
  const realIndex = join(repo, '.git', 'index');
  if (existsSync(realIndex)) copyFileSync(realIndex, tempIndex);
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex, GIT_AUTHOR_NAME: 'mcp', GIT_AUTHOR_EMAIL: 'mcp@local', GIT_COMMITTER_NAME: 'mcp', GIT_COMMITTER_EMAIL: 'mcp@local' };
  try {
    const add = await git(repo, ['add', '-A'], env);
    if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr}`);
    const treeRes = await git(repo, ['write-tree'], env);
    if (treeRes.exitCode !== 0 || !treeRes.stdout.trim()) throw new Error(`git write-tree failed: ${treeRes.stderr}`);
    const tree = treeRes.stdout.trim();
    const parent = (await git(repo, ['rev-parse', 'HEAD'], env)).exitCode === 0 ? (await git(repo, ['rev-parse', 'HEAD'], env)).stdout.trim() : undefined;
    const commitArgs = ['-c', 'user.name=mcp', '-c', 'user.email=mcp@local', 'commit-tree', tree, '-m', `checkpoint: ${reason}`];
    if (parent) commitArgs.push('-p', parent);
    const commitRes = await git(repo, commitArgs, env);
    if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) throw new Error(`git commit-tree failed: ${commitRes.stderr}`);
    const commit = commitRes.stdout.trim();
    const update = await git(repo, ['update-ref', `${REF_PREFIX}${id}`, commit], env);
    if (update.exitCode !== 0) throw new Error(`update-ref failed: ${update.stderr}`);
    return { id, tree };
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

export async function listCheckpoints(repo: string): Promise<string[]> {
  const res = await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/mcp-checkpoints']);
  return res.stdout.split('\n').map((l) => l.trim().replace(/^mcp-checkpoints\//, '')).filter(Boolean);
}

/** Restore the working tree to a checkpoint, after taking a safety checkpoint of the current state. */
export async function rollbackTo(repo: string, checkpointId: string): Promise<void> {
  const ref = `${REF_PREFIX}${checkpointId}`;
  const resolve = await git(repo, ['rev-parse', '--verify', ref]);
  if (resolve.exitCode !== 0) throw new Error(`unknown checkpoint: ${checkpointId}`);
  const sha = resolve.stdout.trim();
  await createCheckpoint(repo, `pre-rollback-to-${checkpointId}`);
  const reset = await git(repo, ['read-tree', '--reset', '-u', sha]);
  if (reset.exitCode !== 0) throw new Error(`read-tree failed: ${reset.stderr}`);
  const clean = await git(repo, ['clean', '-fd']);
  if (clean.exitCode !== 0) throw new Error(`git clean failed: ${clean.stderr}`);
}

/** Clone if absent, otherwise fast-forward only. Never forces, never rewrites history. */
/** 只接受无凭据的 https:// 与 git@host:owner/repo 两种形式，拒绝 file://、ssh:// 及内嵌用户名口令 */
export function assertSafeRepoUrl(repoUrl: string): void {
  const okHttps = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\w.\-/]+\.git$/.test(repoUrl) || /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[\w.\-/]+$/.test(repoUrl);
  const okSsh = /^git@[A-Za-z0-9.-]+:[\w.\-/]+(\.git)?$/.test(repoUrl);
  if (!okHttps && !okSsh) throw new Error('repo_url must be an https git URL without credentials, or git@host:owner/repo');
  if (/^https?:\/\/[^/]*@/.test(repoUrl)) throw new Error('repo_url must not embed credentials');
  if (repoUrl.includes('..')) throw new Error('repo_url must not contain ..');
}

export async function syncRepo(repo: string, repoUrl: string, branch?: string): Promise<string> {
  assertSafeRepoUrl(repoUrl);
  if (!existsSync(join(repo, '.git'))) {
    mkdirSync(repo, { recursive: true });
    const args = ['clone', '--quiet', ...(branch ? ['--branch', branch] : []), repoUrl, repo];
    const clone = await git(dirnameOf(repo), args);
    if (clone.exitCode !== 0) throw new Error(`clone failed: ${clone.stderr}`);
    return 'cloned';
  }
  const fetch = await git(repo, ['fetch', '--prune', 'origin']);
  if (fetch.exitCode !== 0) throw new Error(`fetch failed: ${fetch.stderr}`);
  const merge = await git(repo, ['merge', '--ff-only', `origin/${branch ?? 'HEAD'}`]);
  if (merge.exitCode !== 0) throw new Error(`ff-only merge failed (diverged): ${merge.stderr}`);
  return 'fast-forwarded';
}

function dirnameOf(p: string): string {
  const idx = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return idx > 0 ? p.slice(0, idx) : '.';
}

export function readWorktreeFile(repo: string, rel: string): string {
  return readFileSync(join(repo, rel), 'utf8');
}

export function writeWorktreeFile(repo: string, rel: string, content: string): void {
  writeFileSync(join(repo, rel), content, 'utf8');
}