# ADR 0004 — 网关到执行器的传输拓扑

- Status: Accepted
- Date: 2026-12-09

## Context

目标形态是“Gemini → VPS 网关（认证/限速/审计）→ 本机 runner（工具真正在用户 PC 上执行）”。
本机 runner 只监听 `127.0.0.1:9000`，通过 `ssh -R 127.0.0.1:9000:127.0.0.1:9000 vps1` 把端口映射到
VPS 宿主的 loopback。网关此前运行在 docker bridge 网络（`ports: 127.0.0.1:8787:8787`），
容器内的 `127.0.0.1` 是容器自己的 loopback，**不是**宿主 loopback，因此
`UPSTREAM_MCP_URL=http://127.0.0.1:9000` 永远连不上隧道 → fetch 失败 → Hono 返回裸 500。
本地双进程复现（runner:9000 + gateway:8787 同机）转发完全正常（200 / 7 工具），
证明代码路径没问题，问题只在网络命名空间。

## Decision

1. gateway 改为 `network_mode: host`，容器 loopback 即宿主 loopback，可直接访问 `127.0.0.1:9000`。
2. 同时引入 `HOST` 配置项（默认 `127.0.0.1`），compose 内显式 `HOST=127.0.0.1`：
   host 网络下若仍监听 `0.0.0.0`，8787 会直接暴露到公网，绕过 nginx 的限速与 TLS。
3. 转发加固（同属本 ADR 的行为契约）：
   - 透传 `accept`、`content-type`、`mcp-session-id`（双向），不再丢弃会话头；
   - **两个阶段都不许裸 500**：fetch 阶段与 body 消费阶段的失败统一映射为
     `502 {error:"upstream_unreachable", detail}` 或 `504 {error:"upstream_timeout"}`；
     上游非 2xx 原样透传状态码与 body；
   - `detail` 只暴露错误类别（`err.cause.code` 优先，如 ECONNREFUSED/UND_ERR_SOCKET，否则 `err.name`），
     完整 message 只进服务端日志，避免向调用方泄露内部主机与端口；
   - 超时默认 600s，可用 `UPSTREAM_TIMEOUT_MS` 覆盖（1s..3600s）。取值理由：sync 工具 ≤15s、
     background 立即返回，而 `publish_changes` 的 git push 无上界。**GET 的 SSE 长连也受同一上限约束**，
     依赖长连的部署应显式设 `UPSTREAM_TIMEOUT_MS=3600000`；
   - **GET /mcp 保持流式透传**（SSE 增量语义），该路径 body 阶段出错只能表现为流中断，属可接受降级；
   - 不向上游转发 `authorization`：runner 侧无认证需求，避免把 Bearer 令牌扩散到执行机日志。
4. `scripts/smoke-upstream.mjs` 作为该链路的可复现验收：注册→授权→token→tools/list→tools/call→刷新，
   任何一步失败即非零退出。

## Alternatives considered

- **ssh `GatewayPorts clientspecified` + 绑定 docker bridge IP**（如 `-R 172.17.0.1:9000:...`，
  容器经 `host.docker.internal` 访问）：保留 bridge 隔离，但要改 VPS sshd 全局策略，
  且让“客户端可指定非 loopback 远端端口”，暴露面与运维复杂度都更高。
- **容器内跑 socat/nginx 中转到 host-gateway**：多一层进程与镜像依赖，故障面更大，收益只是保住 bridge。
- **保持 bridge 并用 `--add-host` + 隧道绑 0.0.0.0**：等于把 runner 端口暴露到公网，直接否决。

## Consequences

- 正向：链路简单、无额外进程；`HOST` 配置让“host 网络”不会顺带暴露公网；错误可诊断（502/504 + 根因）。
- 负向：gateway 失去 bridge 网络隔离（vhost 早已 host 网络，边界主要由 nginx + 进程用户承担）；
  compose 不再有 `ports` 映射，`docker ps` 里看不到端口，排障需看 `ss -ltnp`。
- 运维：host 网络下 8787 的暴露完全依赖 `HOST=127.0.0.1`，属于**不能删的配置**（smoke 与部署手册都已标注）。
