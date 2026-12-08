import { describe, expect, it } from 'vitest';
import { callTool, listTools } from '../src/mcp/tools/index.js';
import { createContext } from '../src/mcp/tools/context.js';

const ctx = () => createContext({ env: { WORKSPACES_DIR: '/tmp/does-not-matter' } });

describe('tool dispatch', () => {
  it('lists tools through the same manifest as the HTTP surface', () => {
    expect(listTools().map((t) => t.name)).toHaveLength(7);
  });

  it('reports unknown tools as a clean error result', async () => {
    const res = await callTool('nope', {}, ctx());
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('nope');
  });

  it('rejects malformed arguments with a validation error, not a throw', async () => {
    const res = await callTool('code_read', { mode: 'nonsense' }, ctx());
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('mode');
  });

  it('code_edit is blocked on the protected branch', async () => {
    const res = await callTool('code_edit', {
      action: 'create_or_overwrite', workspace: 'repo', branch: 'main', path: 'a.ts', content: 'x',
    }, ctx());
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain('protected');
  });
});
