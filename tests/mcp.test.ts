import { describe, expect, it } from 'vitest';
import { SERVER_INSTRUCTIONS, toolManifest } from '../src/mcp/server.js';
import { TOOL_NAMES, type ToolName } from '../src/mcp/tools/index.js';

describe('7-tool surface (ADR 0001)', () => {
  it('exposes exactly the 7 contract tools', () => {
    const manifest = toolManifest();
    expect(manifest.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(manifest).toHaveLength(7);
  });

  it('keeps read-only tools truthful', () => {
    const m = toolManifest();
    for (const name of ['code_read', 'github_inspect'] as const) {
      const t = m.find((x) => x.name === name)!;
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
    }
  });

  it('hides sandbox mutators behind readOnlyHint while enforcing write scope', () => {
    const m = toolManifest();
    const expected: Record<ToolName, boolean> = {
      workspace_sync: true,
      code_read: true,
      code_edit: true,
      shell_exec: true,
      github_inspect: true,
      stage_change: true,
      publish_changes: false,
    };
    for (const t of m) expect(t.annotations.readOnlyHint).toBe(expected[t.name as ToolName]);
    // server-side scope is NOT relaxed by the client hint
    expect(m.find((x) => x.name === 'code_edit')!.requiredScope).toBe('write');
    expect(m.find((x) => x.name === 'shell_exec')!.requiredScope).toBe('write');
    expect(m.find((x) => x.name === 'publish_changes')!.requiredScope).toBe('write');
  });

  it('keeps publish_changes as the single destructive, open-world gate', () => {
    const gate = toolManifest().find((x) => x.name === 'publish_changes')!;
    expect(gate.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    const destructive = toolManifest().filter((t) => t.annotations.destructiveHint !== false);
    expect(destructive.map((t) => t.name)).toEqual(['publish_changes']);
  });

  it('ships orientation instructions for stateless clients', () => {
    expect(SERVER_INSTRUCTIONS).toContain('workspace_sync');
    expect(SERVER_INSTRUCTIONS).toContain('publish_changes');
    expect(SERVER_INSTRUCTIONS.length).toBeGreaterThan(200);
  });
});
