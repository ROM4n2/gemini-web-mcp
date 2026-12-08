import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readLines, searchText, findMatches, listEntries, truncateHead, globToRegExp } from '../src/core/readUtils.js';

let root = '';
let file = '';
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-read-')).replace(/\\/g, '/'));
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  file = join(root, 'src', 'a.ts');
  writeFileSync(file, ['export const a = 1;', 'export const b = 2;', '// needle', 'export const c = 3;'].join('\n') + '\n');
  writeFileSync(join(root, 'src', 'deep', 'b.ts'), 'const needle = 42;\n');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('read primitives (parity with pi read)', () => {
  it('numbers lines from offset', () => {
    const r = readLines(file, { offset: 2, limit: 2 });
    expect(r.text).toContain('     2| export const b = 2;');
    expect(r.text).toContain('     3| // needle');
    expect(r.text).not.toContain('a = 1');
  });
  it('truncates at the line budget and says so', () => {
    const r = truncateHead(['1','2','3'].join('\n'), 2);
    expect(r.truncated).toBe(true);
    expect(r.text.split('\n')).toHaveLength(2);
    expect(r.hint).toContain('first 2 of 3');
  });
  it('finds needles across nested dirs with a glob filter', () => {
    const hits = searchText(root, 'needle', { glob: 'src/**/*.ts' });
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(hits[0]!.text).toContain('needle');
  });
  it('glob matching treats ** and * correctly', () => {
    expect(globToRegExp('src/**/*.ts').test('src/deep/b.ts')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/a.ts')).toBe(true);
    expect(globToRegExp('*.ts').test('src/a.ts')).toBe(false);
  });
  it('lists directories with a trailing slash marker', () => {
    const r = listEntries(join(root, 'src'));
    expect(r.text).toContain('a.ts');
    expect(r.text).toContain('deep/');
  });
  it('finds files by glob pattern', () => {
    const found = findMatches(root, root, (rel) => globToRegExp('src/**/*.ts').test(rel));
    expect(found.some((f) => f.endsWith('deep/b.ts'))).toBe(true);
  });
});
describe('code_read tool dispatch', () => {
  it('reads through the tool with workspace confinement', async () => {
    const { callTool, listTools } = await import('../src/mcp/tools/index.js');
    const { createContext } = await import('../src/mcp/tools/context.js');
    const ctx = createContext({ env: { WORKSPACES_DIR: root }, workspacesRoot: root });
    expect(listTools()).toHaveLength(7);
    const res = await callTool('code_read', { workspace: '.', mode: 'read_lines', path: 'src/a.ts', offset: 1, limit: 2 }, ctx);
    expect(res.isError).toBe(true); // 工作区 slug '.' 非法，围栏应拒绝
    const ok = await callTool('code_read', { workspace: 'ws', mode: 'list' }, ctx);
    expect(ok.isError).toBe(true); // 不存在的 workspace
  });
});
