import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const LF = String.fromCharCode(10);
const BOM = String.fromCharCode(0xfeff);

export class EditMatchError extends Error {
  override name = 'EditMatchError';
}

export type Hunk = { readonly oldText: string; readonly newText: string };

type Span = { readonly start: number; readonly end: number; readonly newText: string };

/** Exact-match, non-overlapping edits applied against the ORIGINAL text (pi edit semantics). */
export function renderEdits(original: string, hunks: readonly Hunk[]): string {
  const hasBom = original.startsWith(BOM);
  const body = normalizeToLF(hasBom ? original.slice(1) : original);
  const spans: Span[] = [];
  for (const hunk of hunks) {
    const needle = normalizeToLF(hunk.oldText);
    if (!needle) throw new EditMatchError('oldText must not be empty');
    const first = body.indexOf(needle);
    if (first < 0) throw new EditMatchError(`oldText not found: ${truncateForMessage(needle)}`);
    const second = body.indexOf(needle, first + 1);
    if (second >= 0) throw new EditMatchError(`oldText is not unique (2+ matches): ${truncateForMessage(needle)}`);
    spans.push({ start: first, end: first + needle.length, newText: normalizeToLF(hunk.newText) });
  }
  spans.sort((x, y) => x.start - y.start);
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i]!.start < spans[i - 1]!.end) throw new EditMatchError('edits overlap; merge them into one edit');
  }
  let out = '';
  let cursor = 0;
  for (const span of spans) { out += body.slice(cursor, span.start) + span.newText; cursor = span.end; }
  out += body.slice(cursor);
  return (hasBom ? BOM : '') + out;
}

export function applyEdits(filePath: string, hunks: readonly Hunk[]): string {
  const original = readFileSync(filePath, 'utf8');
  const out = renderEdits(original, hunks);
  writeFileSync(filePath, out, 'utf8');
  return out;
}

export function applyWrite(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, normalizeToLF(content), 'utf8');
}

export function normalizeToLF(text: string): string {
  return text.split('\r\n').join(LF).split('\r').join(LF);
}

function truncateForMessage(text: string): string {
  const oneLine = text.replace(/\n/g, '\\n');
  return oneLine.length > 60 ? `${oneLine.slice(0, 60)}…` : oneLine;
}