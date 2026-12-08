import { z } from 'zod';
import type { ToolDefinition } from './index.js';
import { textTool } from './index.js';
import { resolveSafeWorkspacePath } from '../../core/workspaceLock.js';
import { existsAndIsFile, findMatches, globToRegExp, listEntries, readLines, searchText } from '../../core/readUtils.js';
import { git } from '../../core/execRunner.js';

const input = z.object({
  workspace: z.string(),
  mode: z.enum(['read_lines', 'search', 'find', 'list', 'git_diff']),
  path: z.string().optional(),
  pattern: z.string().optional(),
  glob: z.string().optional(),
  offset: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(500).optional(),
}).refine((v) => v.mode !== 'search' || typeof v.pattern === 'string', { message: 'mode=search requires pattern', path: ['pattern'] });

export const codeReadTool: ToolDefinition = {
  name: 'code_read',
  title: 'Read code',
  description: 'Read a file with line numbers, search file contents (ripgrep semantics), find files by glob, list a directory, or show a git diff. Read-only.',
  requiredScope: 'read',
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  input,
  handler: async (raw, ctx) => {
    const args = raw as z.infer<typeof input>;
    const opts = { workspacesRoot: ctx.workspacesRoot };
    if (args.mode === 'read_lines') {
      const target = resolveSafeWorkspacePath(args.workspace, args.path ?? '', opts);
      if (!existsAndIsFile(target)) return textTool(`not a file: ${args.path}`, true);
      const r = readLines(target, { ...(args.offset ? { offset: args.offset } : {}), ...(args.limit ? { limit: args.limit } : {}) });
      return textTool(r.hint ? `${r.text}\n\n[${r.hint}]` : r.text);
    }
    if (args.mode === 'list') {
      const dir = resolveSafeWorkspacePath(args.workspace, args.path ?? '.', opts);
      const r = listEntries(dir, args.limit ?? 500);
      return textTool(r.hint ? `${r.text}\n\n[${r.hint}]` : r.text);
    }
    const wsRoot = resolveSafeWorkspacePath(args.workspace, '.', opts);
    if (args.mode === 'search') {
      const hits = searchText(wsRoot, args.pattern ?? '', { ...(args.glob ? { glob: args.glob } : {}), limit: args.limit ?? 100 });
      const out = hits.map((h) => `${h.path}:${h.line}: ${h.text}`).join('\n');
      return textTool(hits.length ? out : `no matches for ${args.pattern}`);
    }
    if (args.mode === 'find') {
      const re = globToRegExp(args.glob ?? args.pattern ?? '*');
      const files = findMatches(wsRoot, wsRoot, (rel) => re.test(rel), args.limit ?? 1000);
      return textTool(files.join('\n') || 'no files matched');
    }
    const status = await git(wsRoot, ['status', '--short', '--branch']);
    const diffArgs = args.path ? ['diff', '--', args.path] : ['diff'];
    const diff = await git(wsRoot, diffArgs);
    const body = diff.stdout.length > 20_000 ? `${diff.stdout.slice(0, 20_000)}\n[truncated]` : diff.stdout;
    return textTool(`${status.stdout}\n${body}`);
  },
};