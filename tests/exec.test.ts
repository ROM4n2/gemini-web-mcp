import { describe, expect, it } from 'vitest';
import { FORBIDDEN_ENV_KEY, buildSandboxedEnv } from '../src/core/privacy.js';

it('never forwards gateway secrets into the sandbox', () => {
  const parent = {
    PATH: '/usr/bin',
    HOME: '/home/worker',
    GH_TOKEN: 'ghp_x',
    OAUTH_SIGNING_SECRET: 'abc',
    ADMIN_PASSWORD_HASH: 'scrypt:aa:bb',
    OPENAI_API_KEY: 'sk-x',
    CLOUDFLARE_API_TOKEN: 'cf',
    AWS_SECRET_ACCESS_KEY: 'aws',
    GITHUB_TOKEN: 'gh',
    RANDOM_THING: 'keep-out',
  };
  const env = buildSandboxedEnv(parent);
  const keys = Object.keys(env);
  for (const k of keys) expect(FORBIDDEN_ENV_KEY.test(k), `leaked ${k}`).toBe(false);
  expect(keys).not.toContain('RANDOM_THING');
  expect(env.PATH).toBe('/usr/bin');
});
