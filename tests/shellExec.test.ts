import { existsSync, mkdtempSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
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
  it('rejects a model-supplied allow_network argument (network stays off)', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: ['echo', 'x'], allow_network: true }, ctx as never);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('invalid arguments');
  });

  it('runs a cheap command synchronously', async () => {
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', 'process.stdout.write("hi")'] }, ctx);
    expect(res.isError).toBeFalsy();
    expect(res.content[0]!.text).toContain('hi');
  });
  it('times out without restarting: the command body runs exactly once', async () => {
    const marker = join(root, 'demo', 'once.txt');
    const body = `require('fs').appendFileSync(process.argv[1],'x');setTimeout(()=>{},4000)`;
    const res = await callTool('shell_exec', { mode: 'sync', workspace: 'demo', args: [process.execPath, '-e', body, marker], wait_ms: 600 }, ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/timed out/);
    await new Promise((r) => setTimeout(r, 4500));
    expect(readFileSync(marker, 'utf8')).toBe('x');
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