import { describe, expect, it } from 'vitest';
import { ProtectedBranchError, assertBranchAllowlist, scanDiffForSecrets, scrubVisibleSecrets } from '../src/core/protect.js';

it('blocks direct pushes to protected branches', () => {
  for (const b of ['main', 'master', 'Main', 'trunk']) {
    expect(() => assertBranchAllowlist(b, ['main', 'master', 'trunk'])).toThrow(ProtectedBranchError);
  }
  expect(() => assertBranchAllowlist('feat/x', ['main', 'master'])).not.toThrow();
});

it('blocks secret-bearing diffs', () => {
  expect(() => scanDiffForSecrets('+const k = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";')).toThrow();
  expect(() => scanDiffForSecrets('+const k = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789";')).not.toThrow();
  expect(runNoThrow(() => scanDiffForSecrets('+const a = 1;'))).toBe(true);
});

it('masks secrets in the visible branch name only when they match prefixes', () => {
  expect(scrubVisibleSecrets('feat/ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toContain('[REDACTED_SECRET]');
});

const runNoThrow = (fn: () => unknown): boolean => {
  try {
    fn();
    return true;
  } catch {
    return false;
  }
};
