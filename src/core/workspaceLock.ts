import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export class PathEscapeError extends Error {
  override name = 'PathEscapeError';
}

export class SensitiveFileError extends Error {
  override name = 'SensitiveFileError';
}

const SEP = '/';
const SLUG = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

const SENSITIVE_NAMES = new Set(['.git/config']);
const SENSITIVE_GLOBS: readonly RegExp[] = [
  /^\.env(?:$|\.(?!example$)(?:[^/]+))$/,
  /^\.dev\.vars(\.|$)/,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa/,
  /^id_ed25519/,
  /^\.git\/hooks\//,
];

export type LockOptions = { readonly workspacesRoot: string };

/** Logical + realpath containment check inside ${WORKSPACES_DIR}/{slug}. */
export function resolveSafeWorkspacePath(workspace: string, relativePath: string, opts: LockOptions): string {
  if (!SLUG.test(workspace) || workspace.startsWith('.')) {
    throw new PathEscapeError(`invalid workspace slug '${workspace}'`);
  }
  const root = toSlash(opts.workspacesRoot);
  const workspaceDir = toSlash(join(root, workspace));
  const target = isAbsolute(relativePath) ? relativePath : join(workspaceDir, relativePath);
  const logical = toSlash(resolve(target));
  if (logical !== workspaceDir && !logical.startsWith(workspaceDir + SEP)) {
    throw new PathEscapeError(`path escapes workspace: ${relativePath}`);
  }
  const rel = logical.slice(workspaceDir.length + 1);
  if (rel && isSensitive(rel)) throw new SensitiveFileError(`sensitive file blocked: ${rel}`);
  if (existsSync(logical)) {
    const real = toSlash(realpathSync(logical));
    if (real !== workspaceDir && !real.startsWith(workspaceDir + SEP)) {
      throw new PathEscapeError(`symlink escapes workspace: ${relativePath}`);
    }
  }
  return logical;
}

function toSlash(value: string): string {
  return value.split(String.fromCharCode(92)).join(SEP).replace(/\/+$/, '');
}

function isSensitive(rel: string): boolean {
  const normalized = rel.split(String.fromCharCode(92)).join(SEP).replace(/\/+$/, '');
  if (SENSITIVE_NAMES.has(normalized)) return true;
  for (const p of SENSITIVE_GLOBS) if (p.test(normalized)) return true;
  return false;
}

/** Best-effort symlink probe used by callers that need it. */
export function isSymlink(absPath: string): boolean {
  try {
    return lstatSync(absPath).isSymbolicLink();
  } catch {
    return false;
  }
}
