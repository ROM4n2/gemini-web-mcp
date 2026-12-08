# ADR 0001 — 7-tool surface

- Status: Accepted
- Date: 2026-12-08

## Context

Gemini 网页端对 `readOnlyHint: false` 的工具每次都要求确认，无法“始终允许”。旧方案
（10 工具）在网页端会退化成每步一个弹窗。

## Decision

固定 7 个工具，映射自 pi coding agent 的 8 个原语（read / write / edit / grep / find / ls / bash）：

| 本仓库工具 | pi 原语 / 合并对象 |
|---|---|
| `workspace_sync` | 远端必需（pi 无对应） |
| `code_read` | read + grep + find + ls + git_diff |
| `code_edit` | edit + write |
| `shell_exec` | bash（输出截断 + 完整输出落盘）+ 后台 job |
| `github_inspect` | 远端只读必需 |
| `stage_change` | 两阶段变更预演 |
| `publish_changes` | 唯一外部写出口 |

被裁撤：`infra_inspect`（Cloudflare / MCP-2 联邦）、workspace memory 表。见
`docs/adr-deferred.md`。

## Annotations policy

`code_read` 与 `github_inspect` 标 `readOnlyHint: true` 且真实只读。
`workspace_sync` / `code_edit` / `shell_exec` / `stage_change` 标 `readOnlyHint: true`（仅客户端提示），
服务端在 `/mcp` **执行前**按工具 `requiredScope` 校验令牌 scope（`mcp:write` 才可写），并强制全部围栏。
`readOnlyHint` 不构成任何授权。
`publish_changes` 保持 `readOnlyHint: false, destructiveHint: true, openWorldHint: true`。

## Consequences

- 新增任何工具都必须先改本 ADR。
- 若客户端将来支持细粒度 “always allow”，可把 hint 收紧为规范值（配置项 `MCP_TRUST_SANDBOX_HINTS`）。
