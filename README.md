# gemini-web-mcp

A self-hosted **remote MCP server** that lets `gemini.google.com` (Connected Apps) operate a
sandboxed Linux workspace: sync a GitHub repo, read code, edit code, run commands, inspect PRs /
CI failures, preview changes, and publish through a single approval gate.

Standalone by design: this repository does **not** track any upstream. It is a from-scratch
implementation of a 7-tool contract, informed by `gemini-bastion-mcp`'s public architecture notes
(see `docs/adr/0001-tool-surface.md`).

## Why 7 tools

Web Gemini prompts on every tool call unless the tool advertises `readOnlyHint: true`. A large tool
surface turns a five-minute task into a click festival. The surface here is the smallest set that
closes the loop:

| # | Tool | Purpose | readOnly |
|---|---|---|---|
| 1 | `workspace_sync` | clone / ff-only sync / list / rollback / cancel job | no |
| 2 | `code_read` | read, grep, find, list, git diff, pack | **yes** |
| 3 | `code_edit` | exact-match edits, create, delete | no |
| 4 | `shell_exec` | bounded command run (single process, killed on timeout), explicit background jobs, status | no |
| 5 | `github_inspect` | PR / issue / failed Actions logs (read-only) | **yes** |
| 6 | `stage_change` | persist a change plan (15 min TTL) | no |
| 7 | `publish_changes` | **the single external write exit**, always prompts | no (destructive) |

### Authorization

- `GET /oauth/authorize` requires an admin session (`POST /admin/login` with `ADMIN_PASSWORD_HASH`); anonymous clients cannot mint tokens.
- 每个工具声明 `requiredScope`，`/mcp` 在**执行前**校验令牌 scope：`mcp:write` 才能调用 `code_edit` / `shell_exec` / `workspace_sync` / `stage_change` / `publish_changes`；`mcp:read`/`mcp:tools` 只能读。`readOnlyHint` 仅影响客户端弹窗，不改变服务端授权。

## Requirements

- Node.js >= 22.23.4
- Docker (for deployment). **Isolation要求**：`shell_exec` 只有在 Linux 且宿主安装 `bwrap` 时才启用文件系统/网络隔离；`SANDBOX_STRICT_ISOLATION=true` 时缺少 bwrap 将 fail-closed 拒绝执行。非 Linux 宿主仅做 env 白名单清洗，并在工具输出中显式标注 `sandbox: none`。
- `GIT_CONFIG_GLOBAL` untouched; repo-local `merge.ff=only` and LF-only line endings

## Quick start (local)

```bash
npm install --save-exact
cp .env.example .env        # fill OAUTH_SIGNING_SECRET, GH_TOKEN, PUBLIC_DOMAIN
npm run typecheck
npm test
npm run dev                 # http://127.0.0.1:8787/healthz
```

## Layout

```text
src/
  config.ts            env validation, fail-closed
  app.ts               HTTP surface (/, /healthz, .well-known, /mcp)
  auth/                OAuth 2.1: DCR, PKCE, token rotation, origin allowlist
  mcp/                 low-level MCP Server + Streamable HTTP transport + tools
  core/                workspace confinement, git snapshots, sandboxed exec, publication gate
tests/                 vitest contract tests (written first)
docker/                Dockerfile + compose (no published host port)
docs/adr/              architecture decisions
```

## Security model (summary)

- Only internal port `8787`; ingress via TLS reverse proxy (nginx / tunnel).
- OAuth 2.1 + PKCE `S256` + dynamic client registration; opaque tokens stored hashed.
- Path confinement by logical + realpath check; sensitive-file blacklist (`.env*`, `*.pem`,
  `.git/config`, `.git/hooks/*`).
- `buildSandboxedEnv()` strips every gateway secret before spawning commands.
- `SecretScrubber` redacts tokens from tool output.
- Protected branches (`main` / `master` / default) cannot be pushed to.
- See `docs/adr/0002-security-boundary.md`.