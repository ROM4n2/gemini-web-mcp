import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { scrubSecrets } from './privacy.js';

/**
 * 追加式 JSONL 审计日志，带“自动清理最旧记录”的保留策略：
 * - retentionMs：超过保留期的记录丢弃；
 * - maxLines / maxBytes：从最新往回保留，超出即丢弃最旧的。
 * 每 PRUNE_EVERY 次写入或单次写入后超限时触发一次整理（重写为临时文件后原子替换）。
 */

export type AuditEntry = { readonly at: string; readonly tool: string; readonly args: string; readonly ms: number; readonly ok: boolean };
export type AuditPolicy = { readonly maxBytes?: number; readonly maxLines?: number; readonly retentionMs?: number };
export type AuditLog = { readonly file: string; append(entry: AuditEntry): void; prune(): number };

const DEFAULTS = { maxBytes: 5 * 1024 * 1024, maxLines: 20_000, retentionMs: 30 * 86_400_000 };
const PRUNE_EVERY = 100;

export function createAuditLog(file: string, now: () => number = Date.now, policy: AuditPolicy = {}): AuditLog {
  const lim = { ...DEFAULTS, ...policy };
  mkdirSync(dirname(file), { recursive: true });
  let writes = 0;

  const prune = (): number => {
    if (!existsSync(file)) return 0;
    const raw = readFileSync(file, 'utf8');
    if (raw.length === 0) return 0;
    const cutoff = now() - lim.retentionMs;
    const kept: string[] = [];
    let bytes = 0;
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = (lines[i] ?? '').trim();
      if (line === '') continue;
      let at = Number.NaN;
      try { at = Date.parse(String((JSON.parse(line) as { at?: string }).at)); } catch { at = Number.NaN; }
      if (Number.isNaN(at)) continue;
      if (at < cutoff) break;
      const size = Buffer.byteLength(line) + 1;
      if (kept.length >= lim.maxLines || bytes + size > lim.maxBytes) break;
      kept.push(line);
      bytes += size;
    }
    const removed = lines.filter((l) => l.trim() !== '').length - kept.length;
    if (removed > 0) {
      const tmp = file + '.tmp';
      writeFileSync(tmp, kept.length > 0 ? kept.reverse().join('\n') + '\n' : '');
      renameSync(tmp, file);
    }
    return removed;
  };

  const append = (entry: AuditEntry): void => {
    appendFileSync(file, JSON.stringify(entry) + '\n');
    writes += 1;
    const tooBig = existsSync(file) && statSync(file).size > lim.maxBytes;
    if (writes >= PRUNE_EVERY || tooBig) {
      writes = 0;
      prune();
    }
  };

  return { file, append, prune };
}

const SENSITIVE_KEY = /(token|secret|password|passwd|credential|authorization|api[-_]?key|private[-_]?key)/i;

/** 敏感键的值先脱敏，再截断；避免把令牌/口令写进审计文件。 */
export function redactArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => redactArgs(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? '[redacted]' : redactArgs(v);
    }
    return out;
  }
  return value;
}

/**
 * 参数摘要：先按键名脱敏，再对自由文本做模式擦除（Bearer/ghp_/AKIA/sk- 等），
 * 最后只留长度与首 200 字符 —— 避免把大块代码或藏在 argv 里的令牌写进审计。
 */
export function summarizeArgs(args: unknown): string {
  const full = JSON.stringify(redactArgs(args ?? {}));
  const text = scrubSecrets(full);
  return 'len=' + text.length + ' ' + text.slice(0, 200);
}
