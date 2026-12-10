import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAuditLog, redactArgs, summarizeArgs } from '../src/core/auditLog.js';

const dirs: string[] = [];
const tempFile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'gwm-audit-'));
  dirs.push(dir);
  return join(dir, 'audit.jsonl');
};
afterEach(() => { while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true }); });

const entry = (at: number, tool = 'code_read') => ({ at: new Date(at).toISOString(), tool, args: 'len=2 {}', ms: 5, ok: true });
const lines = (file: string): string[] => readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');

describe('audit log retention', () => {
  it('drops entries older than the retention window', () => {
    const file = tempFile();
    const clock = { now: 1_800_000_000_000 };
    const log = createAuditLog(file, () => clock.now, { retentionMs: 60_000, maxLines: 1000, maxBytes: 1_000_000 });
    log.append(entry(clock.now));
    clock.now += 30_000;
    log.append(entry(clock.now));
    clock.now += 90_000; // 此时 t0 与 t0+30s 都已超出 60s 保留期
    log.append(entry(clock.now));
    expect(log.prune()).toBe(2);
    expect(lines(file)).toHaveLength(1);
  });

  it('keeps only the newest entries when maxLines is exceeded', () => {
    const file = tempFile();
    const clock = { now: 1_800_000_000_000 };
    const log = createAuditLog(file, () => clock.now, { retentionMs: 86_400_000, maxLines: 3, maxBytes: 1_000_000 });
    for (let i = 0; i < 6; i += 1) {
      clock.now += 1_000;
      log.append(entry(clock.now, 'tool-' + i));
    }
    log.prune();
    const kept = lines(file).map((l) => (JSON.parse(l) as { tool: string }).tool);
    expect(kept).toEqual(['tool-3', 'tool-4', 'tool-5']);
  });

  it('keeps only what fits in maxBytes, newest first', () => {
    const file = tempFile();
    const clock = { now: 1_800_000_000_000 };
    const log = createAuditLog(file, () => clock.now, { retentionMs: 86_400_000, maxLines: 1000, maxBytes: 260 });
    for (let i = 0; i < 6; i += 1) {
      clock.now += 1_000;
      log.append(entry(clock.now, 't' + i));
    }
    log.prune();
    const kept = lines(file);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length).toBeLessThan(6);
    expect(Buffer.byteLength(kept.join('\n') + '\n')).toBeLessThanOrEqual(260);
  });

  it('ignores malformed lines instead of crashing', () => {
    const file = tempFile();
    writeFileSync(file, 'not-json\n' + JSON.stringify(entry(1_800_000_000_000)) + '\n');
    const log = createAuditLog(file, () => 1_800_000_000_000, { retentionMs: 86_400_000, maxLines: 10, maxBytes: 10_000 });
    expect(log.prune()).toBe(1);
    expect(lines(file)).toHaveLength(1);
  });

  it('summarizes arguments without dumping them whole', () => {
    const big = summarizeArgs({ content: 'x'.repeat(5_000) });
    expect(big.length).toBeLessThan(240);
    expect(big.startsWith('len=')).toBe(true);
  });

  it('scrubs tokens embedded in free text (argv)', () => {
    const summary = summarizeArgs(['curl', '-H', 'Authorization: Bearer ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456', 'https://example.com']);
    expect(summary).not.toContain('ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456');
    expect(summary).toContain('curl');
  });

  it('redacts credential-looking keys before logging', () => {
    const summary = summarizeArgs({ token: 'ghp_should_not_appear', nested: { password: 'hunter2', file: 'a.ts' }, args: ['ok'] });
    expect(summary).not.toContain('ghp_should_not_appear');
    expect(summary).not.toContain('hunter2');
    expect(summary).toContain('a.ts');
    expect((redactArgs({ apiKey: 'k' }) as { apiKey: string }).apiKey).toBe('[redacted]');
  });
});
