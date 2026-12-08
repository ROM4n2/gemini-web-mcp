import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EditMatchError, applyEdits, applyWrite } from '../src/core/applyEdits.js';

let dir = '';
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gwm-edit-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const mk = (name: string, content: string): string => {
  const f = join(dir, name);
  writeFileSync(f, content);
  return f;
};

describe('applyEdits (parity with pi edit)', () => {
  it('applies non-overlapping edits against the original text', () => {
    const f = mk('a.ts', 'const a = 1;\nconst b = 2;\n');
    applyEdits(f, [{ oldText: 'a = 1', newText: 'a = 10' }, { oldText: 'b = 2', newText: 'b = 20' }]);
    expect(readFileSync(f, 'utf8')).toBe('const a = 10;\nconst b = 20;\n');
  });
  it('refuses a non-unique oldText', () => {
    const f = mk('b.ts', 'x\nx\n');
    expect(() => applyEdits(f, [{ oldText: 'x', newText: 'y' }])).toThrow(EditMatchError);
  });
  it('refuses overlapping edits in one call', () => {
    const f = mk('c.ts', 'abcdef\n');
    expect(() => applyEdits(f, [{ oldText: 'abc', newText: 'X' }, { oldText: 'bcd', newText: 'Y' }])).toThrow(EditMatchError);
  });
  it('normalizes CRLF to LF and keeps a BOM', () => {
    const f = mk('d.ts', '\uFEFFa\r\nb\r\n');
    applyEdits(f, [{ oldText: 'a\nb', newText: 'a\nc' }]);
    expect(readFileSync(f, 'utf8')).toBe('\uFEFFa\nc\n');
  });
  it('creates parent dirs on write', () => {
    const f = join(dir, 'nested', 'deep', 'e.ts');
    applyWrite(f, 'export {};\n');
    expect(readFileSync(f, 'utf8')).toBe('export {};\n');
  });
});
