import { resolve } from 'node:path';
import { scrubSecrets, secretsFromEnv } from '../../core/privacy.js';

export type ToolContext = {
  readonly env: Record<string, string | undefined>;
  readonly workspacesRoot: string;
  readonly protectedBranches: readonly string[];
  readonly scrub: (text: string) => string;
};

export function createContext(overrides: Partial<ToolContext> & { readonly env: Record<string, string | undefined> }): ToolContext {
  const workspacesRoot = overrides.workspacesRoot
    ?? resolve(overrides.env.WORKSPACES_DIR ?? './workspaces').replace(/\\/g, '/');
  const knownSecrets = secretsFromEnv(overrides.env);
  return {
    env: overrides.env,
    workspacesRoot,
    protectedBranches: overrides.protectedBranches ?? ['main', 'master', 'trunk'],
    scrub: (text) => scrubSecrets(text, knownSecrets),
  };
}

export function contextFromConfig(cfg: { readonly workspacesDir: string; readonly env: Record<string, string | undefined> }): ToolContext {
  return createContext({ env: cfg.env, workspacesRoot: cfg.workspacesDir });
}
