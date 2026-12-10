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

## 网关→本机执行器（runner）拓扑（ADR 0004）

链路：`gateway 容器(172.30.0.x) → 172.30.0.1:9000 [socat] → 127.0.0.1:9000 [SSH 反向隧道] → 本机 runner`

- 为什么不能直接用 `UPSTREAM_MCP_URL=http://127.0.0.1:9000`：bridge 网络下容器内 `127.0.0.1` 是容器自己（旧 500 根因）。
- 为什么不改 host 网络：宿主 loopback 还有 harbor 管理面（8081/8444/8445/8446）、docker-proxy（8090/18080）、
  sing-box（8443）；模型驱动的工具进程一旦被注入就能横向探测这些“只信 localhost”的服务（ADR 0004 已否决）。
- 安装中继（幂等，VPS 已装 socat；**必须在 compose up 之后执行**，因为要解析专用网桥接口名）：

  ```bash
  scp scripts/install-socat-relay.sh vps1:/tmp/ && ssh vps1 'bash /tmp/install-socat-relay.sh'
  # 自定义：GWM_RELAY_LISTEN_IP / GWM_RELAY_LISTEN_PORT / GWM_RELAY_UPSTREAM / GWM_RELAY_NETWORK
  ```

- 宿主机防火墙是 `ufw default deny incoming`，只放行 80/443/32276。容器访问宿主 IP 默认被拒（**含网关自己**），
  所以脚本会加一条**仅按接口**的窄规则：`ufw allow in on br-<runner_net前12位> to any port 9000 proto tcp`。
  其它网桥（harbor 172.18、cokernel 172.19）上的容器仍无法访问该端口——这正是我们与 host 网络方案的核心差别。

- compose 不变式：`runner_net` 专用网络（`172.30.0.0/24`）、`HOST=0.0.0.0`（容器内）、
  `ports: 127.0.0.1:8787:8787`、**禁止** `network_mode: host`（`tests/compose.test.ts` 会拦）。
- M5 启用上游时：`.env` 设 `UPSTREAM_MCP_URL=http://172.30.0.1:9000`。
- 上游故障语义：runner 不在 → `502 upstream_unreachable`（detail=ECONNREFUSED）；超时 → `504 upstream_timeout`。
- 验收：`GWM_BASE_URL=https://mcp.<domain> GWM_ADMIN_PASSWORD=... node scripts/smoke-upstream.mjs`
  （发现→DCR→授权→token→tools/list→tools/call→refresh 全链路）。

## 启用本机执行（M5，ADR 0004）

前置：本机已按 `docs/runbook-local-runner.md` 安装并跑起 runner + 隧道；VPS 上中继已装且 `ufw` 规则存在。

```bash
# .env 追加两键（幂等）
ssh vps1 'cd /srv/gemini-web-mcp && grep -q "^UPSTREAM_MCP_URL=" .env || cat >> .env <<EOF
UPSTREAM_MCP_URL=http://172.30.0.1:9000
RUNNER_SHARED_SECRET=<32+ 字符，与本机 secret.txt 一致>
EOF'
ssh vps1 'cd /srv/gemini-web-mcp && docker compose up -d --force-recreate gateway'
```

回滚（删除两键并重建，无需重建镜像）：

```bash
ssh vps1 'cd /srv/gemini-web-mcp && sed -i "/^UPSTREAM_MCP_URL=/d;/^RUNNER_SHARED_SECRET=/d" .env && docker compose up -d --force-recreate gateway'
```

## 更新部署（含回滚锚点）

```bash
# 0) 先用当前镜像打回滚锚点（幂等，可重复）
ssh vps1 'docker tag gemini-web-mcp:local gemini-web-mcp:prev || true'

# 1) 从 main 浅克隆并构建（不在 VPS 上常驻源码树）
ssh vps1 'cd /srv/gemini-web-mcp && rm -rf _tmp && git clone --depth 1 https://github.com/ROM4n2/gemini-web-mcp.git _tmp \
  && docker build -q -f _tmp/docker/Dockerfile -t gemini-web-mcp:local _tmp && rm -rf _tmp'

# 2) 重建 gateway（vhost / edge / harbor 不动）
ssh vps1 'cd /srv/gemini-web-mcp && docker compose up -d --force-recreate gateway'

# 3) 验收（只读，失败非零退出）
ssh vps1 'bash -s' < scripts/verify-live.sh

# 4) 全链路冒烟：在本机跑（脚本要 Node ≥22；口令从 VPS 读入环境变量，不落盘不打印）
GWM_BASE_URL=https://mcp.<domain> \
GWM_ADMIN_PASSWORD="$(ssh vps1 'sed -n "s/^ADMIN_PASSWORD=//p" /root/.gwm-admin-secret')" \
node scripts/smoke-upstream.mjs
```

回滚（30 秒内，不需要重建镜像）：

```bash
ssh vps1 'docker tag gemini-web-mcp:prev gemini-web-mcp:local && cd /srv/gemini-web-mcp && docker compose up -d --force-recreate gateway'
```

注意：
- `.env` 在 M4 不改（`UPSTREAM_MCP_URL` 保持缺省，行为与部署前等价）；M5 才加该键。
- gateway 重建期间 `/mcp` 短暂 502（约数秒），已连接的 Gemini 会话会在下次请求自动重试。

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
### Gemini Connector 互操作要点（实测坑）

接入 `gemini.google.com` 的 Connected Apps 时，以下三点缺一不可，都是实测踩出来的：

1. **DCR 必须公开**：Gemini 的机器调用没有管理员 cookie，`/oauth/register` 不能要求登录。
2. **回调域名是 `*.googleusercontent.com`**：Google 实际发送 `https://oauth-redirect[-sandbox|-test].googleusercontent.com/{r|a}/user_bound_custom-mcp-<id>`，只放行 `google.com` 会 400，UI 报“服务器拒绝了 Google 重定向网址”。
3. **token 端点必须接受 `application/x-www-form-urlencoded`**：RFC 6749 标准客户端都这么发，只解析 JSON 会 400，Google 侧报“必须关联账号才能使用此自定义应用”。

成功链路的访问日志特征：`POST /oauth/register 201` → `GET /oauth/authorize 302` → `POST /oauth/token 200` → `GET /mcp 200 (text/event-stream)` + `POST /mcp 200/202`。