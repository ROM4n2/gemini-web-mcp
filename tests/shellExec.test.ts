import { mkdtempSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callTool } from '../src/mcp/tools/index.js';
import { createContext } from '../src/mcp/tools/context.js';

let root = '';
let ctx: ReturnType<typeof createContext>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'gwm-exec-')).replace(/\\/g, '/');
  mkdirSync(join(root, 'demo'), { recursive: true });
  ctx = createContext({ env: { DATA_DIR: join(root, 'data'), ARTIFACTS_DIR: join(root, 'data', 'artifacts'), DATABASE_PATH: ':memory:' }, workspacesRoot: root });
});
afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ } });

describe('shell_exec', () => {
  it('runs a cheap command synchronously', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', 'process.stdout.write("hi")'] }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain('hi');
  });
  it('promotes without restarting: the same process keeps running and finishes', async () => {
    const marker = join(root, 'demo', 'promoted.txt');
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', `setTimeout(()=>require('fs').writeFileSync(process.argv[1],'done'),1200)`, marker], wait_ms: 500 }, ctx);
    const text = res.content[0]!.text;
    expect(text).toMatch(/promoted job-/);
    const jobId = /promoted (job-[\w-]+)/.exec(text)?.[1]!;
    await new Promise((r) => setTimeout(r, 2500));
    const status = await callTool('shell_exec', { mode: 'status', job_id: jobId }, ctx);
    expect(status.content[0]!.text).toMatch(/succeeded/);
    expect(readFileSync(marker, 'utf8')).toBe('done');
  });

  it('runs a background job to completion', async () => {
    const marker = join(root, 'demo', 'bg.txt');
    const res = await callTool('shell_exec', { mode: 'background', workspace: 'demo', args: [process.execPath, '-e', `require('fs').writeFileSync(process.argv[1],'bg')`, marker], objective: 'write marker' }, ctx);
    const jobId = /started (job-[\w-]+)/.exec(res.content[0]!.text)?.[1]!;
    await new Promise((r) => setTimeout(r, 1500));
    const status = await callTool('shell_exec', { mode: 'status', job_id: jobId }, ctx);
    expect(status.content[0]!.text).toMatch(/succeeded/);
    expect(readFileSync(marker, 'utf8')).toBe('bg');
  });
  it('reports a non-zero exit as an error result', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', 'process.exit(3)'] }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('exit=3');
  });
});