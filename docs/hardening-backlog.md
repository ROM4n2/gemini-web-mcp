# Hardening backlog (from final read-only review, 2026-12-09)

评审结论：APPROVED WITH NOTES @ b26ee1a（69 tests green, tsc 0）。以下为**非阻塞**后续项。

| # | 项 | 现状 | 建议 |
|---|---|---|---|
| H1 | bwrap `--ro-bind / /` 宿主全盘只读可见 | 只堵写与网络 | 收窄为 `/usr,/bin,/lib*,/etc,/opt` + 工作区 bind |
| H2 | `SANDBOX_STRICT_ISOLATION` 默认 false | 无 bwrap 时 fail-open | 生产 `.env` 显式置 `true`，部署冒烟验证 bwrap 分支 |
| H3 | diff 密钥扫描仅在 `publish_changes` 传 `workspace` 时执行 | 可选路径 | 让 `github_pr` 强制要求 workspace，或由服务端按 repo 反查 |
| H4 | background artifact 日志未 scrub（仅返回值 scrub） | wrapper 直写 fd | wrapper 内套 `SecretScrubber` 或落盘后异步重写 |
| H5 | 无 OAuth refresh_token 轮换 | 仅 authorization_code | 补 refresh_token grant + 家族重放吊销 |
| H6 | `stage_change` 无审批人字段 | 单管理员模式 | 多用户时补 actor 记录（audit_logs） |