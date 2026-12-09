import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCheckpoint, listCheckpoints, rollbackTo } from '../src/core/gitSnapshot.js';
import { git } from '../src/core/execRunner.js';

let repo = '';

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'gwm-git-'));
  await git(repo, ['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe('non-destructive checkpoints', () => {
  it('snapshots the working tree without touching HEAD', async () => {
    writeFileSync(join(repo, 'a.txt'), 'two\n');
    const head = (await git(repo, ['rev-parse', 'HEAD'])).stdout.trim();
    const cp = await createCheckpoint(repo, 'before-edit');
    expect(cp.id).toMatch(/^cp-/);
    expect((await git(repo, ['rev-parse', 'HEAD'])).stdout.trim()).toBe(head);
    const refs = await listCheckpoints(repo);
    expect(refs).toContain(cp.id);
  });
  it('rolls back the working tree to a checkpoint', async () => {
    writeFileSync(join(repo, 'a.txt'), 'three\n');
    const cp = await createCheckpoint(repo, 'snap3');
    writeFileSync(join(repo, 'a.txt'), 'four\n');
    await rollbackTo(repo, cp.id);
    const { readWorktreeFile } = await import('../src/core/gitSnapshot.js');
    expect(readWorktreeFile(repo, 'a.txt')).toBe('three\n');
    expect((await git(repo, ['status', '--porcelain'])).stdout).toContain('a.txt');
  });
});
describe('repo url guard', () => {
  it('accepts https and git@ forms, rejects credentials and local paths', async () => {
    const { assertSafeRepoUrl } = await import('../src/core/gitSnapshot.js');
    expect(() => assertSafeRepoUrl('https://github.com/ROM4n2/gemini-web-mcp.git')).not.toThrow();
    expect(() => assertSafeRepoUrl('https://github.com/ROM4n2/gemini-web-mcp')).not.toThrow();
    expect(() => assertSafeRepoUrl('git@github.com:ROM4n2/gemini-web-mcp.git')).not.toThrow();
    for (const bad of ['file:///etc', 'ssh://host/x', 'https://user:pass@github.com/a/b.git', '/srv/gemini-web-mcp', 'https://github.com/a/b/../../etc']) {
      expect(() => assertSafeRepoUrl(bad), bad).toThrow();
    }
  });
});
