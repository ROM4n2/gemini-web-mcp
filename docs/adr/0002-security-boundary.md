# ADR 0002 — Security boundary

- Status: Accepted
- Date: 2026-12-08

## Decision

1. 网关进程持有全部密钥（`GH_TOKEN`、`OAUTH_SIGNING_SECRET`）；`buildSandboxedEnv()` 以白名单
   构建子进程环境，禁止继承任何密钥（含 `FORBIDDEN_ENV_KEY_PATTERN` 兜底）。
2. `resolveSafeWorkspacePath()` 做逻辑路径 + 父目录/目标 `realpath` 双校验；拒绝悬空软链；
   黑名单按**路径任一段**匹配：`.env*`、`.dev.vars*`、`*.pem`、`*.key`、`id_rsa*`、`id_ed25519*`、
   任意 `.git/config` 与 `.git/hooks/*`（子目录同样生效），`.env.example` 例外放行。
3. `DATA_DIR` 与 `WORKSPACES_DIR` 重叠 → 启动失败（fail-closed）。
4. `shell_exec`：Linux + `bwrap` 时默认 `--unshare-net` 断网；无 bwrap 时输出显式标注 `sandbox: none`，
   `SANDBOX_STRICT_ISOLATION=true` 则 fail-closed。同步预算 ≤ 15s，超时转为**独立后台进程**（输出落 artifact 并 scrub）。
5. `publish_changes` 物理拦截 `main`/`master`/default branch 直推；diff 含密钥则拒绝。
6. 所有外部输出经 `wrapUntrustedData()` 包裹为不可信数据边界。

## Rationale

远程 LLM 客户端对宿主机的每一次访问都必须可解释、可回滚、可切断。
