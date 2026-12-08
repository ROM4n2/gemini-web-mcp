# Deferred Gap Register

| Gap | Why deferred | Trigger | Owner |
|---|---|---|---|
| `infra_inspect`（Cloudflare zones/DNS/workers/WAF） | 当前部署（nginx + 自托管 compose）不需要 CF API | 迁移到 CF Workers/Pages 时 | lead |
| MCP-2 下游联邦（`downstream_list`/`downstream_call`） | 无下游 MCP 消费方 | 接入 ops-mcp 或 DB MCP 时 | lead |
| workspace memory 表 | 本地已有 `.dfs/` 状态与 `AGENTS.md` | 需要跨会话长期记忆时 | lead |
| `isolated-runner` 独立 sidecar | 单工作区 bwrap 已足够 | 多租户或工作区数 > 5 时 | lead |
