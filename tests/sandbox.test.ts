import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bwrapAvailable, runCommand, sandboxArgv } from '../src/core/execRunner.js';

// 该文件专门验证 bwrap：必须绕过 vitest 全局的 GWM_DISABLE_SANDBOX=1
delete process.env.GWM_DISABLE_SANDBOX;
const hasBwrap = bwrapAvailable();

describe.skipIf(!hasBwrap)('bwrap sandbox (Linux only)', () => {
  it('runs git and node with the narrowed mount set', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gwm-bwrap-'));
    try {
      const git = await runCommand({ cwd: dir, command: ['git', '--version'], timeoutMs: 20_000 }, process.env);
      expect(git.sandbox).toBe('bwrap');
      expect(git.exitCode).toBe(0);
      expect(git.stdout).toContain('git version');
      const node = await runCommand({ cwd: dir, command: [process.execPath, '-e', 'require(\'fs\').writeFileSync(\'out.txt\',\'ok\')'], timeoutMs: 20_000 }, process.env);
      expect(node.exitCode).toBe(0);
      const read = await runCommand({ cwd: dir, command: ['cat', 'out.txt'], timeoutMs: 10_000 }, process.env);
      expect(read.stdout).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hides /home, /root and /data from the sandbox view', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gwm-bwrap-'));
    try {
      for (const hidden of ['/home', '/root', '/data']) {
        const probe = await runCommand({ cwd: dir, command: ['sh', '-c', `ls -A ${hidden} 2>/dev/null | wc -l`], timeoutMs: 10_000 }, process.env);
        expect(probe.exitCode, hidden).toBe(0);
        expect(probe.stdout.trim(), hidden).toBe('0');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds argv with --unshare-net and no host root bind', () => {
    const argv = sandboxArgv('/tmp/ws', ['echo', 'hi'], false).argv.join(' ');
    expect(argv).toContain('--unshare-net');
    expect(argv).toContain('--unshare-user');
    expect(argv).not.toContain('--ro-bind / /');
  });
});