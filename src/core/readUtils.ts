import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;
export const GREP_MAX_LINE_LENGTH = 500;

const LF = String.fromCharCode(10);
const BS = String.fromCharCode(92);

export type Truncated = { readonly text: string; readonly truncated: boolean; readonly hint?: string };

export function truncateHead(content: string, maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES): Truncated {
  const lines = content.length === 0 ? [] : content.split(LF);
  if (content.endsWith(LF)) lines.pop();
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (out.length >= maxLines || bytes + line.length + 1 > maxBytes) {
      return { text: out.join(LF), truncated: true, hint: `first ${out.length} of ${lines.length} lines shown` };
    }
    out.push(line);
    bytes += line.length + 1;
  }
  return { text: out.join(LF), truncated: false };
}

export function numberLines(text: string, startLine: number): string {
  if (!text) return '';
  return text.split(LF).map((l, i) => `${String(startLine + i).padStart(6)}| ${l}`).join(LF);
}

export type ReadFileOptions = { readonly offset?: number; readonly limit?: number };

export function readTextFile(absPath: string, opts: ReadFileOptions = {}): Truncated {
  const raw = normalizeNewlines(readFileSync(absPath, 'utf8'));
  const all = raw.split(LF);
  const start = Math.max(1, opts.offset ?? 1);
  if (start > all.length + 1) return { text: '', truncated: false, hint: `offset ${start} is past end of ${all.length} lines` };
  const sliceEnd = opts.limit ? start - 1 + opts.limit : all.length;
  const head = truncateHead(all.slice(start - 1, sliceEnd).join(LF));
  return { text: numberLines(head.text, start), truncated: head.truncated, ...(head.hint ? { hint: head.hint } : {}) };
}

export function listDirectory(absPath: string, limit = 500): Truncated {
  const entries = readdirSync(absPath, { withFileTypes: true })
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  const shown = entries.slice(0, limit);
  return {
    text: shown.join(LF),
    truncated: entries.length > shown.length,
    ...(entries.length > shown.length ? { hint: `${shown.length} of ${entries.length} entries` } : {}),
  };
}

export function findFiles(root: string, baseCwd: string, matcher: (rel: string) => boolean, limit = 1000): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (out.length >= limit) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const abs = join(dir, entry.name);
      const rel = relative(baseCwd, abs).split(BS).join('/');
      if (entry.isDirectory()) walk(abs);
      else if (matcher(rel)) out.push(rel);
      if (out.length >= limit) return;
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

export function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .split('**/').join('\u0000')
    .split('*').join('[^/]*')
    .split('\u0000').join('(?:[^/]*/)*');
  return new RegExp(`^${escaped}$`);
}

export function existsAndIsFile(absPath: string): boolean {
  return existsSync(absPath) && statSync(absPath).isFile();
}

export function normalizeNewlines(text: string): string {
  return text.split('\r\n').join(LF).split('\r').join(LF);
}
