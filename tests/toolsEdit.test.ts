import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools/index.js';
import { createContext } from '../src/mcp/tools/context.js';
import { git } from '../src/core/execRunner.js';

let root = '';
let ctx: ReturnType<typeof createContext>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gwm-tool-')).replace(/\\/g, '/');
  mkdirSync(join(root, 'demo'), { recursive: true });
  await git(join(root, 'demo'), ['init', '-q', '-b', 'feat/x']);
  await git(join(root, 'demo'), ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'demo', 'app.ts'), 'export const v = 1;\n');
  await git(join(root, 'demo'), ['add', '-A']);
  await git(join(root, 'demo'), ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  ctx = createContext({ env: {}, workspacesRoot: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('code_edit through the tool', () => {
  it('applies exact-match patches and reports a checkpoint', async () => {
    const res = await callTool('code_edit', { action: 'patch', workspace: 'demo', branch: 'feat/x', edits: [{ path: 'app.ts', hunks: [{ search: 'v = 1', replace: 'v = 2' }] }] }, ctx);
    expect(res.isError).toBeFalsy();
    expect(readFileSync(join(root, 'demo', 'app.ts'), 'utf8')).toBe('export const v = 2;\n');
    expect(res.content[0]!.text).toContain('checkpoint');
  });
  it('blocks edits on a protected branch', async () => {
    const res = await callTool('code_edit', { action: 'create_or_overwrite', workspace: 'demo', branch: 'main', path: 'x.ts', content: 'x' }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('protected');
  });
  it('blocks writes to sensitive files', async () => {
    const res = await callTool('code_edit', { action: 'create_or_overwrite', workspace: 'demo', branch: 'feat/x', path: '.env', content: 'X=1' }, ctx);
    expect(res.isError).toBe(true);
  });
});

describe('workspace_sync through the tool', () => {
  it('lists workspaces', async () => {
    const res = await callTool('workspace_sync', { action: 'list' }, ctx);
    expect(res.content[0]!.text).toContain('demo');
  });
  it('lists checkpoints created by edits', async () => {
    const res = await callTool('workspace_sync', { action: 'list_checkpoints', workspace: 'demo' }, ctx);
    expect(res.content[0]!.text).toMatch(/cp-/);
  });
});
