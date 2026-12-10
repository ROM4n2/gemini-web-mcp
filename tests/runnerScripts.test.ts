import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

const between = (text: string, from: string, to: string): string => {
  const a = text.indexOf(from);
  const b = text.indexOf(to);
  return a >= 0 && b > a ? text.slice(a, b) : '';
};

describe('runner scripts survive console-level termination (M7)', () => {
  const start = read('scripts/runner-start.ps1');
  const installer = read('scripts/install-local-runner.ps1');
  const guard = read('scripts/runner-guard.ps1');

  it('launches node detached from the supervisor console', () => {
    expect(start).not.toMatch(/&\s+\$config\.nodeExe/);
    expect(start).toMatch(/Start-Process/);
    expect(start).toMatch(/-PassThru/);
    expect(start).toMatch(/\.WaitForExit\(\)/);
  });

  it('quotes the script path passed to node', () => {
    expect(start).toContain("-ArgumentList ('\"' + $runnerJs + '\"')");
  });

  it('redirects stdout and stderr to two different files', () => {
    const out = /-RedirectStandardOutput \$(\w+)/.exec(start)?.[1];
    const err = /-RedirectStandardError \$(\w+)/.exec(start)?.[1];
    expect(out).toBeTruthy();
    expect(err).toBeTruthy();
    expect(out).not.toBe(err);
  });

  it('waits (not exits) when the port is already served, so the task never lands in a restart loop', () => {
    const busy = between(start, 'port {1} already served', 'continue');
    expect(busy).toContain('waiting to take over');
    expect(busy).toContain('Start-Sleep -Seconds 10');
    expect(busy).not.toMatch(/exit 1/);
  });

  it('registers watchdogs that call the guard script with the configured port', () => {
    expect(installer).toMatch(/gwm-runner-guard/);
    expect(installer).toMatch(/gwm-runner-tunnel-guard/);
    expect(installer).toMatch(/-RepetitionInterval/);
    expect(installer).toMatch(/runner-guard\.ps1" -TaskName/);
    expect(installer).toMatch(/-HealthUrl "http:\/\/127\.0\.0\.1:' \+ \$Port/);
    expect(installer).not.toMatch(/-Command "[^"]*-Filter/);
  });

  it('guard restores supervision, trusts health, and only kills a stuck node', () => {
    const nodeCheck = guard.indexOf('Get-CimInstance Win32_Process');
    const stateCheck = guard.indexOf("$task.State -ne 'Running'");
    const healthCall = guard.indexOf('if (Test-Health)');
    const kill = guard.indexOf('Stop-Process');
    expect(nodeCheck).toBeGreaterThan(-1);
    expect(stateCheck).toBeGreaterThan(nodeCheck);
    expect(healthCall).toBeGreaterThan(stateCheck);
    expect(kill).toBeGreaterThan(healthCall);
    expect(guard).toMatch(/healthy -> nothing to do/);
    // 只杀 node 由 supervisor 重新拉起，不再 Stop/Start 任务（那样会打断等待中的 supervisor）
    expect(guard).not.toMatch(/Stop-ScheduledTask/);
  });

  it('uninstall removes all four tasks and kills stale supervisors inside that branch', () => {
    const branch = between(installer, 'if ($Uninstall) {', 'exit 0');
    for (const name of ['$runnerTask', '$tunnelTask', '$runnerGuard', '$tunnelGuard']) {
      expect(branch).toContain(name);
    }
    expect(branch).toMatch(/runner-start\.ps1/);
    expect(branch).toMatch(/Stop-Process/);
  });

  it('clears stale instances before the registration block', () => {
    const block = between(installer, '# 注册前先清掉旧实例', 'Register-ScheduledTask -TaskName $name');
    expect(block).toMatch(/runner-start\.ps1/);
    expect(block).toMatch(/Stop-Process/);
    expect(block).toMatch(/Get-NetTCPConnection/);
  });
});
