import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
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
  it('promotes a command that exceeds the wait budget to a job', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', 'setTimeout(()=>{},5000)'], wait_ms: 500 }, ctx);
    const text = res.content[0]!.text;
    expect(text).toMatch(/promoted job-/);
    const jobId = /promoted (job-[\w-]+)/.exec(text)?.[1]!;
    const status = await callTool('shell_exec', { mode: 'status', job_id: jobId }, ctx);
    expect(status.content[0]!.text).toContain(jobId);
  });
  it('reports a non-zero exit as an error result', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', 'process.exit(3)'] }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('exit=3');
  });
});
