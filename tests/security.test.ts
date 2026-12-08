import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PathEscapeError, SensitiveFileError, resolveSafeWorkspacePath } from '../src/core/workspaceLock.js';
import { scrubSecrets } from '../src/core/privacy.js';

let root = '';
let ws = '';

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'gwm-')).replace(/\\/g, '/'));
  ws = join(root, 'workspaces');
  mkdirSync(join(ws, 'repo'), { recursive: true });
  writeFileSync(join(ws, 'repo', 'ok.ts'), 'export const a = 1;\n');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const opts = () => ({ workspacesRoot: ws.replace(/\\/g, '/') });

it('accepts a path inside the workspace', () => {
  const out = resolveSafeWorkspacePath('repo', 'ok.ts', opts());
  expect(out.endsWith('ok.ts')).toBe(true);
});

it('rejects ../ traversal and absolute escapes', () => {
  expect(() => resolveSafeWorkspacePath('repo', '../escape.txt', opts())).toThrow(PathEscapeError);
  expect(() => resolveSafeWorkspacePath('repo', join(root, 'outside.txt'), opts())).toThrow(PathEscapeError);
});

it('rejects a symlink that points outside the workspace', () => {
  const outside = join(root, 'secret.txt');
  writeFileSync(outside, 'top secret\n');
  try {
    symlinkSync(outside, join(ws, 'repo', 'leak.txt'));
  } catch {
    // Windows without developer mode / nativestrict: symlinks unavailable
    return;
  }
  expect(() => resolveSafeWorkspacePath('repo', 'leak.txt', opts())).toThrow(PathEscapeError);
});

it('rejects Windows-style traversal and slash-normalized escapes', () => {
  expect(() => resolveSafeWorkspacePath('repo', '..\\..\\etc', opts())).toThrow(PathEscapeError);
});

it('rejects invalid workspace slugs', () => {
  for (const slug of ['', '..', '../x', 'a/b', 'a\\b', '.hidden']) {
    expect(() => resolveSafeWorkspacePath(slug, 'ok.ts', opts())).toThrow(PathEscapeError);
  }
});

it('honours the sensitive-file blacklist', () => {
  for (const rel of ['.env', '.env.local', '.dev.vars', 'server.pem', 'k.key', 'id_rsa', 'id_ed25519',
    '.git/config', '.git/hooks/pre-commit']) {
    expect(() => resolveSafeWorkspacePath('repo', rel, opts())).toThrow(SensitiveFileError);
  }
  expect(() => resolveSafeWorkspacePath('repo', '.env.example', opts())).not.toThrow();
  // nested sensitive files must also be blocked
  for (const rel of ['packages/app/.env', 'svc/config/.env.local', 'pkg/deploy/server.pem', 'a/.git/hooks/pre-commit']) {
    expect(() => resolveSafeWorkspacePath('repo', rel, opts())).toThrow(SensitiveFileError);
  }
});

describe('secret scrubbing', () => {
  it('redacts the common token families', () => {
    const raw = [
      'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
      'github_pat_11ABCDEFG0abcdefghijklmnop',
      'sk-proj-abcdefghijklmnopqrstuvwxyz',
      ['AIza', 'SyB1', 'EXAMPLEabcdefghijklmnopqrstu0123'].join(''),
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    ].join('\n');
    const out = scrubSecrets(raw);
    expect(out.match(/[REDACTED_SECRET]/g)?.length).toBeGreaterThanOrEqual(4);
    expect(out).not.toMatch(/ghp_/);
    expect(out).not.toMatch(/github_pat_/);
    expect(out).not.toMatch(/AIzaSy/);
    expect(out).not.toContain('AIzaSyB1EXAMPLE');
  });

  it('redacts explicitly registered secrets even without a token prefix', () => {
    const out = scrubSecrets('leak super-secret-value-123456 end', ['super-secret-value-123456']);
    expect(out).toContain('[REDACTED_SECRET]');
    expect(out).not.toContain('super-secret-value-123456');
  });

  it('leaves innocent text alone', () => {
    expect(scrubSecrets('const a = 1;')).toBe('const a = 1;');
  });
});