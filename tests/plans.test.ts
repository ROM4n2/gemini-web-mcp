import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools/index.js';
import { createContext } from '../src/mcp/tools/context.js';
import { git } from '../src/core/execRunner.js';

let root = '';
let ctx: ReturnType<typeof createContext>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gwm-plan-')).replace(/\\/g, '/');
  mkdirSync(join(root, 'demo'), { recursive: true });
  await git(join(root, 'demo'), ['init', '-q', '-b', 'feat/x']);
  await git(join(root, 'demo'), ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'demo', 'm.ts'), 'export const v = 1;\n');
  await git(join(root, 'demo'), ['add', '-A']);
  await git(join(root, 'demo'), ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  ctx = createContext({ env: { DATABASE_PATH: ':memory:', ARTIFACTS_DIR: join(root, 'artifacts') }, workspacesRoot: root });
});
afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* lock */ } });

describe('stage -> execute -> rollback (R6)', () => {
  it('executes a staged plan and rolls it back', async () => {
    const staged = await callTool('stage_change', { workspace: 'demo', branch: 'feat/x', summary: 'bump v', payload: { edits: [{ path: 'm.ts', hunks: [{ search: 'v = 1', replace: 'v = 2' }] }] } }, ctx);
    expect(staged.isError).toBeFalsy();
    const planId = /staged (plan-[0-9a-f]+)/.exec(staged.content[0]!.text)?.[1]!;
    expect(planId).toMatch(/^plan-/);
    const exec = await callTool('publish_changes', { action: 'execute_staged_plan', plan_id: planId }, ctx);
    expect(exec.isError).toBeFalsy();
    expect(readFileSync(join(root, 'demo', 'm.ts'), 'utf8')).toBe('export const v = 2;\n');
    const rollback = await callTool('publish_changes', { action: 'rollback_plan', plan_id: planId }, ctx);
    expect(rollback.isError).toBeFalsy();
    expect(readFileSync(join(root, 'demo', 'm.ts'), 'utf8')).toBe('export const v = 1;\n');
  });
  it('refuses to execute an unknown plan', async () => {
    const res = await callTool('publish_changes', { action: 'execute_staged_plan', plan_id: 'plan-deadbeef' }, ctx);
    expect(res.isError).toBe(true);
  });
  it('blocks a PR whose HEAD branch is protected', async () => {
    const res = await callTool('publish_changes', { action: 'github_pr', repo: 'o/r', branch: 'main', base: 'dev', title: 'fix thing' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('protected');
  });

  it('allows base=main for a feature head (checked against gh, not blocked locally)', async () => {
    const res = await callTool('publish_changes', { action: 'github_pr', repo: 'o/r', branch: 'feat/x', base: 'main', title: 'fix thing' }, ctx);
    expect(res.content[0]!.text).not.toContain('protected');
  });

  it('refuses to execute a plan on a protected or mismatched branch', async () => {
    const staged = await callTool('stage_change', { workspace: 'demo', branch: 'main', summary: 'evil', payload: { edits: [{ path: 'm.ts', hunks: [{ search: 'v = 1', replace: 'v = 9' }] }] } }, ctx);
    const planId = /staged (plan-[0-9a-f]+)/.exec(staged.content[0]!.text)?.[1]!;
    const exec = await callTool('publish_changes', { action: 'execute_staged_plan', plan_id: planId }, ctx);
    expect(exec.isError).toBe(true);
    expect(exec.content[0]!.text).toContain('protected');
  });
});