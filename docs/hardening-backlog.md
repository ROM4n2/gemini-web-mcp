# Hardening backlog (from final read-only review, 2026-12-09)

评审结论：APPROVED WITH NOTES @ b26ee1a（69 tests green, tsc 0）。以下为**非阻塞**后续项。

| # | 项 | 现状 | 建议 |
|---|---|---|---|
| H1 | ~~bwrap 全盘只读~~ | **已修**：`tmpfs /` + 仅 ro-bind `/usr /bin /sbin /lib* /etc /opt`，`/data /root /home` 用 tmpfs 遮蔽 | — |
| H2 | ~~strict 默认 false~~ | **已修**：`NODE_ENV=production` 下默认 strict，除非显式 `false` | — |
| H3 | diff 密钥扫描仅在 `publish_changes` 传 `workspace` 时执行 | 可选路径 | 让 `github_pr` 强制要求 workspace，或由服务端按 repo 反查 |
| H4 | background artifact 日志未 scrub（仅返回值 scrub） | wrapper 直写 fd | wrapper 内套 `SecretScrubber` 或落盘后异步重写 |
| H5 | ~~无 OAuth refresh_token 轮换~~ | **已修**（ADR 0003 / M1）：refresh_token grant + 轮换 + 30s 宽限 + 家族重放吊销 | 持久化见 M2 |
| H6 | `stage_change` 无审批人字段 | 单管理员模式 | 多用户时补 actor 记录（audit_logs） |
| H7 | ~~无 refresh_token grant~~ | **已修**（ADR 0003 / M1）：每小时掉线根因消除 | — |
| H8 | 应用层限速为单实例内存桶 | 多副本时各算各的 | 需要多副本时再引入独立 Redis（勿复用 harbor-redis） || H9 | 容器内 bwrap 需 privileged 才能工作 | 已接受降级方案（strict=false） | 用宿主机 systemd 的 isolated-runner 承载 bwrap，容器只做网关 |
