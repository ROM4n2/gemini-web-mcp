# gemini-web-mcp

自托管的**远程 MCP 服务器**：让 `gemini.google.com`（Connected Apps）操作一个受沙盒约束的
Linux 工作区——同步 GitHub 仓库、读代码、改代码、跑命令、查 PR/CI、预演变更，并通过**唯一的
审批闸门**发布。

本仓库独立维护，**不跟踪任何上游**；是一个 7 工具契约的从零实现。

## 为什么是 7 个工具

Web Gemini 对未声明 `readOnlyHint: true` 的工具会**每次调用都弹确认框**。工具面一多，五分钟的
任务会变成连连看。7 个工具是闭环所需的最小集合（明细见 README.md 表格）。

## 快速开始

```bash
npm install --save-exact
cp .env.example .env
npm run typecheck && npm test
npm run dev      # http://127.0.0.1:8787/healthz
```

## 安全模型（摘要）

- 容器不发布任何宿主端口，只走 TLS 反向代理。
- OAuth 2.1 + PKCE；令牌哈希存储、家族轮换。
- 路径逻辑 + realpath 双校验；敏感文件黑名单。
- 子进程环境变量白名单，网关密钥一律剥离。
- 输出经 `SecretScrubber` 脱敏；`main`/`master` 禁止直推。

详见 `docs/adr/0002-security-boundary.md`。
