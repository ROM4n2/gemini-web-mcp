import { scrubSecrets } from './privacy.js';

export class ProtectedBranchError extends Error {
  override name = 'ProtectedBranchError';
}

export class DiffSecretError extends Error {
  override name = 'DiffSecretError';
}

/** Reject any attempt to publish onto a protected branch (main/master/default). */
export function assertBranchAllowlist(branch: string, protectedBranches: readonly string[]): void {
  const normalized = branch.trim().toLowerCase();
  if (!normalized) throw new ProtectedBranchError('a target branch is required');
  for (const p of protectedBranches) {
    if (normalized === p.trim().toLowerCase()) {
      throw new ProtectedBranchError(`refusing to publish to protected branch '${branch}'`);
    }
  }
}

/** Refuse to publish a diff that contains token-shaped material. */
export function scanDiffForSecrets(diff: string): void {
  const indicators = [
    /gh[pousr]_[A-Za-z0-9]{20,}/,
    /github_pat_[A-Za-z0-9_]{20,}/,
    /sk-[A-Za-z0-9_\-]{16,}/,
    /AIza[0-9A-Za-z\-_]{30,}/,
    /-{3}BEGIN [A-Z ]*PRIVATE KEY/,
  ];
  const joined = diff.replace(/\s+/g, '');
  for (const p of indicators) {
    if (p.test(diff) || p.test(joined)) throw new DiffSecretError('diff appears to contain a secret');
  }
}

/** Mask token-shaped strings in client-visible summaries. */
export function scrubVisibleSecrets(text: string): string {
  return scrubSecrets(text);
}
