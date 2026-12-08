import { describe, expect, it } from 'vitest';
import { FORBIDDEN_ENV_KEY, buildSandboxedEnv } from '../src/core/privacy.js';
import { hostExec } from '../src/core/hostExec.js';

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
it('hostExec only receives secrets through the explicit extraEnv channel', () => {
  const parentEnv = { GH_TOKEN: 'ghp_secret', PATH: process.env.PATH };
  const scrubbed = hostExec(process.execPath, ['-e', 'process.stdout.write(String(process.env.GH_TOKEN))'], { parentEnv });
  expect(scrubbed.stdout).toBe('undefined');
  const injected = hostExec(process.execPath, ['-e', 'process.stdout.write(String(process.env.GH_TOKEN))'], { parentEnv, extraEnv: { GH_TOKEN: 'ghp_secret' } });
  expect(injected.stdout).toBe('ghp_secret');
});
