# Security Policy

## 报告漏洞

请**不要**开公开 issue。使用 GitHub 的 [Private vulnerability reporting](../../security/advisories/new)，
或邮件联系维护者。我们会在 7 天内答复，并在修复发布后公开致谢（如你同意）。

## 支持范围

仅最新 `main` 与最近一个 release tag 接受安全修复。

## 安全设计（摘要）

- OAuth 2.1 + PKCE S256 + DCR；`/oauth/authorize` 需管理员登录。
- 所有工具在**执行前**按 `requiredScope` 校验令牌：写操作必须 `mcp:write`。
- 路径围栏（逻辑 + realpath）与按路径段的敏感文件黑名单。
- 子进程 env 白名单（`buildSandboxedEnv`），网关密钥不进入沙盒。
- 输出经 `SecretScrubber` 脱敏；`main`/`master` 禁止直推（含 staged plan 执行）。
- 详见 `docs/adr/0002-security-boundary.md`。

## 已知限制

见 `docs/hardening-backlog.md`（bwrap 只读范围、strict 默认值等）。
