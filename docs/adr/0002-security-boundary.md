# ADR 0002 — Security boundary

- Status: Accepted
- Date: 2026-12-08

## Decision

1. 网关进程持有全部密钥（`GH_TOKEN`、`OAUTH_SIGNING_SECRET`）；`buildSandboxedEnv()` 以白名单
   构建子进程环境，禁止继承任何密钥（含 `FORBIDDEN_ENV_KEY_PATTERN` 兜底）。
2. `resolveSafeWorkspacePath()` 做逻辑路径 + `realpath` 双校验；拒绝悬空软链；黑名单
   `.env*`、`.dev.vars*`、`*.pem`、`*.key`、`id_rsa*`、`id_ed25519*`、`.git/config`、`.git/hooks/*`。
3. `DATA_DIR` 与 `WORKSPACES_DIR` 重叠 → 启动失败（fail-closed）。
4. `shell_exec` 默认断网（`allow_network: false`），同步预算 ≤ 15s，超出转后台 job。
5. `publish_changes` 物理拦截 `main`/`master`/default branch 直推；diff 含密钥则拒绝。
6. 所有外部输出经 `wrapUntrustedData()` 包裹为不可信数据边界。

## Rationale

远程 LLM 客户端对宿主机的每一次访问都必须可解释、可回滚、可切断。
