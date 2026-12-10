import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');

describe('runner scripts survive console-level termination (M7)', () => {
  const start = read('scripts/runner-start.ps1');
  const installer = read('scripts/install-local-runner.ps1');

  it('launches node detached from the supervisor console so Ctrl+C cannot kill it', () => {
    // 直接 & 调用会共享控制台进程组，控制台事件（0xC000013A）会连 node 一起带走。
    expect(start).not.toMatch(/&\s+\$config\.nodeExe/);
    expect(start).toMatch(/Start-Process/);
    expect(start).toMatch(/-PassThru/);
    expect(start).toMatch(/Wait-Process/);
  });

  it('registers watchdogs for both the runner and the tunnel', () => {
    expect(installer).toMatch(/gwm-runner-guard/);
    expect(installer).toMatch(/gwm-runner-tunnel-guard/);
    expect(installer).toMatch(/-RepetitionInterval/);
  });

  it('watchdogs detect a dead node process, not just a stopped task', () => {
    expect(installer).toMatch(/Get-CimInstance Win32_Process/);
    expect(installer).toMatch(/dist\\runner\.js/);
  });

  it('uninstall removes the watchdogs too', () => {
    expect(installer).toMatch(/runner-guard/);
    expect(installer).toMatch(/Unregister-ScheduledTask/);
  });
});
