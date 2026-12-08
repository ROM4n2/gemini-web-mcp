const MIN_SECRET_LEN = 8;

/** Any env key matching this pattern is stripped before spawning a sandboxed process. */
export const FORBIDDEN_ENV_KEY = /(TOKEN|SECRET|PASSWORD|API_?KEY|CREDENTIAL|PRIVATE_?KEY|_AUTH|OAUTH_SIGNING)/i;

const ALLOWED_ENV_KEYS = new Set([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM', 'TZ', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP',
  'GIT_TERMINAL_PROMPT', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_INDEX_FILE',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'PAGER', 'GIT_PAGER', 'NO_COLOR', 'CI', 'DEBIAN_FRONTEND',
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_\-]{16,}/g,
  /AIza[0-9A-Za-z\-_]{30,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /xox[abposr]-[A-Za-z0-9\-]{10,}/g,
  /(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,})/g,
  /(Authorization:\s*(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+)/gi,
  /(https?:\/\/[^:/\s]+:[^@\s]+@)/g,
];

/**
 * Build a clean child-process environment: allow-list only, forbidden keys stripped,
 * with CI/non-interactive git defaults applied.
 */
export function buildSandboxedEnv(parent: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (!ALLOWED_ENV_KEYS.has(key)) continue;
    if (FORBIDDEN_ENV_KEY.test(key)) continue;
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.CI = 'true';
  env.DEBIAN_FRONTEND = 'noninteractive';
  env.PAGER = 'cat';
  env.GIT_PAGER = 'cat';
  env.NO_COLOR = '1';
  return env;
}

/** Redact known secrets (by value) and token-shaped strings from any text. */
export function scrubSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= MIN_SECRET_LEN) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }
  return out;
}

/** Secrets discovered from the gateway env, for value-based scrubbing. */
export function secretsFromEnv(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(([key, value]) => value && value.length >= MIN_SECRET_LEN && FORBIDDEN_ENV_KEY.test(key))
    .map(([, value]) => value as string);
}
