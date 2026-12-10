import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

describe('runner scripts survive console-level termination (M7)', () => {
  const start = read('scripts/runner-start.ps1');
  const installer = read('scripts/install-local-runner.ps1');
  const guard = read('scripts/runner-guard.ps1');

  it('launches node detached from the supervisor console so Ctrl+C cannot kill it', () => {
    // 直接 & 调用会共享控制台进程组，控制台事件（0xC000013A）会连 node 一起带走。
    expect(start).not.toMatch(/&\s+\$config\.nodeExe/);
    expect(start).toMatch(/Start-Process/);
    expect(start).toMatch(/-PassThru/);
    expect(start).toMatch(/\.WaitForExit\(\)/);
  });

  it('quotes the script path passed to node (paths with spaces would break otherwise)', () => {
    expect(start).toContain("-ArgumentList ('\"' + $runnerJs + '\"')");
  });

  it('redirects stdout and stderr to two different files', () => {
    const out = /-RedirectStandardOutput \$(\w+)/.exec(start)?.[1];
    const err = /-RedirectStandardError \$(\w+)/.exec(start)?.[1];
    expect(out).toBeTruthy();
    expect(err).toBeTruthy();
    expect(out).not.toBe(err);
  });

  it('refuses to start a second instance when the port is already served', () => {
    expect(start).toMatch(/Get-NetTCPConnection/);
    expect(start).toMatch(/already served by another runner/);
  });

  it('registers watchdogs that call a standalone guard script', () => {
    expect(installer).toMatch(/gwm-runner-guard/);
    expect(installer).toMatch(/gwm-runner-tunnel-guard/);
    expect(installer).toMatch(/-RepetitionInterval/);
    // -Command 内嵌引号会被命令行解析吞掉（曾导致 guard 每次 exit=1）
    expect(installer).toMatch(/runner-guard\.ps1" -TaskName/);
    expect(installer).not.toMatch(/-Command "[^"]*-Filter/);
  });

  it('checks the node process before the task state, and probes health', () => {
    const nodeCheck = guard.indexOf('Get-CimInstance Win32_Process');
    const stateCheck = guard.indexOf("State -ne 'Running'");
    expect(nodeCheck).toBeGreaterThan(-1);
    expect(stateCheck).toBeGreaterThan(nodeCheck);
    expect(guard).toMatch(/healthz/);
    expect(guard).toMatch(/Stop-ScheduledTask/);
  });

  it('uninstall removes all four tasks and kills stale supervisors', () => {
    const line = /foreach \(\$t in @\(([^)]*)\)\)/.exec(installer)?.[1] ?? '';
    expect(line).toMatch(/\$runnerTask/);
    expect(line).toMatch(/\$tunnelTask/);
    expect(line).toMatch(/\$runnerGuard/);
    expect(line).toMatch(/\$tunnelGuard/);
    expect(installer).toMatch(/runner-start\.ps1/);
  });

  it('clears stale supervisors and nodes before registering tasks', () => {
    const killIdx = installer.indexOf('Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue');
    const registerIdx = installer.indexOf('Register-ScheduledTask -TaskName $name');
    expect(killIdx).toBeGreaterThan(-1);
    expect(registerIdx).toBeGreaterThan(killIdx);
  });
});
