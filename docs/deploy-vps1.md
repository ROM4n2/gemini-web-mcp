# VPS1 部署手册（nginx SNI 复用，不开新端口）

目标：把 gateway 挂到 `https://mcp.<domain>/mcp`，复用现有 `proxy-edge` 的 443 SNI 分流与通配符证书。

## 前置

- VPS1：`/srv/gemini-web-mcp/`（git clone 本仓库 `main` 分支）
- 生成密钥：`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `.env` 必填：`PUBLIC_DOMAIN=https://mcp.<domain>`、`OAUTH_SIGNING_SECRET`、`GH_TOKEN`（fine-grained，仅目标仓库 Contents RW）、`ADMIN_PASSWORD_HASH`；因本仓库 nginx 用 `$remote_addr` 覆盖 `X-Forwarded-For`，请设 `TRUST_PROXY=true`（否则按真实 IP 分桶失效，登录会退化成全局 5 次/分钟）

## 步骤

1. 构建并启动（不发布宿主端口）：
   `docker compose -f docker/docker-compose.yml up -d --build`
2. 网关自检：`docker compose -f docker/docker-compose.yml ps` 与容器内 `/healthz`。
3. 边缘 SNI 映射（`/srv/harbor/deploy/nginx/stream.conf.template`）新增：
   `mcp.<domain>   127.0.0.1:8447;`（放在 `default` 之前）
4. 新 vhost：把 `docs/deploy/nginx-mcp-proxy-headers.conf` 放到 vhost nginx 的 `/etc/nginx/snippets/mcp-proxy-headers.conf`，再把 `docs/deploy/nginx-mcp.conf` 放入 http{} 上下文（`limit_req_zone` 与 `map` 必须在 http 级；server 块可放 conf.d）。反代 `http://127.0.0.1:8787`。放好后先 `nginx -t`。
5. fail2ban：把 `docs/deploy/fail2ban-mcp.conf` 放进 `/srv/harbor/deploy/fail2ban/jail.d/`，日志路径指向 mcp vhost 的 error.log。
6. DNS：`mcp.<domain>` A → `104.233.151.146`（可用现有 acme.sh 阿里云 DNS API）。
7. 验证：
   - `curl -fsS https://mcp.<domain>/healthz`
   - `curl -fsS https://mcp.<domain>/.well-known/oauth-protected-resource`
   - 浏览器打开 `https://mcp.<domain>/` 查看 portal
8. Gemini 网页端：Settings → Connected Apps → 添加自定义 MCP，URL 填 `https://mcp.<domain>/mcp`，完成一次性 OAuth 授权。

## 关停与回滚

- 按需停机：`docker compose stop gateway`（edge 不动，无上游即无暴露面）
- 回滚：`nginx -t` 前先备份两个 conf；还原后 `docker compose down`

## 边界

- `WORKSPACES_DIR` 只放参与仓库；`DATA_DIR` 与它不得重叠（启动即校验）。
- `publish_changes` 拦截 `main`/`master`/`trunk`；分支合并仍需你本地 `--ff-only`。
## 实测部署记录（2026-12-09）

- **bwrap 在 Docker 内不可用**：即使 `seccomp=unconfined` + `cap_add: SYS_ADMIN`（甚至 `--privileged` 之外的情况）都会在 `make / slave` 处失败；容器内 uid 不在宿主 userns 中。
  - 试过：`--unshare-user`、uid 0、`ALL` caps、`rslave` 挂载 —— 只有 `--privileged` 能让 bwrap 工作。
  - 决策：**不为此开 privileged**（容器逃逸面 > 收益）。部署时 `SANDBOX_STRICT_ISOLATION=false`，`shell_exec` 运行在无额外隔离的容器内（仍有：容器边界、env 白名单、路径围栏、网络默认关闭靠容器网络），工具输出会显式标注 `sandbox: none`。
  - 后续可选：独立的 `isolated-runner` 宿主机 systemd 单元（非容器）跑 bwrap，见 hardening backlog。
- vhost 增加：`/var/log/nginx` 挂载到 `./logs`（fail2ban 读取 `mcp-error.log`），以及 `127.0.0.1:8449` 健康检查 server（避免 PROXY protocol 噪声）。
- fail2ban jail：`/etc/fail2ban/jail.d/mcp-limit-req.local`（filter `nginx-limit-req`，logpath `./logs/mcp-error.log`）。
- 管理口令：`/root/.gwm-admin-secret`（600），首次登录后建议轮换并删除该文件。