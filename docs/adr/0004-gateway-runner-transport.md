# ADR 0004 — 网关到执行器的传输拓扑

- Status: Accepted（2026-12-09 修订：host 网络方案被否决，改为专用网络 + socat 中继）
- Date: 2026-12-09

## Context

目标形态是“Gemini → VPS 网关（认证/限速/审计）→ 本机 runner（工具真正在用户 PC 上执行）”。
本机 runner 只监听 `127.0.0.1:9000`，通过 `ssh -R 127.0.0.1:9000:127.0.0.1:9000 vps1` 把端口映射到
VPS **宿主** loopback。网关原先运行在 docker bridge 网络（`ports: 127.0.0.1:8787:8787`），
容器内的 `127.0.0.1` 是容器自己的 loopback，**不是**宿主 loopback，因此
`UPSTREAM_MCP_URL=http://127.0.0.1:9000` 永远连不上隧道 → fetch 失败 → Hono 返回裸 500。
本地双进程复现（runner:9000 + gateway:8787 同机）转发完全正常（200 / 7 工具），
证明代码路径没问题，问题只在网络命名空间。

## Decision

1. **gateway 保持 bridge 网络，新增加一条专用 docker 网络** `gemini-web-mcp_runner_net`（`172.30.0.0/24`），
   容器只接入该网络 + 发布 `127.0.0.1:8787`（vhost 反代用）。
2. **宿主 systemd 单元 `gemini-runner-relay`**（`scripts/install-socat-relay.sh`）用 socat 把
   `172.30.0.1:9000`（该专用网络的网关地址）转发到 `127.0.0.1:9000`（SSH 隧道）。
   因此容器能碰到的宿主端口**只有 runner 这一个**。
   **关键前提（实测）**：宿主 ufw 默认 `deny incoming`，且 `ufw-before-input -j ufw-not-local` + 只放行
   80/443/32276，因此任何容器 → 宿主 IP 的连接默认被拒（**连网关自己也会被拒**）。所以安装脚本必须
   按接口放行一条窄规则：`ufw allow in on br-<专用网络ID前12位> to 172.30.0.1 port 9000 proto tcp`。
   有了 `-i br-xxx` 限定，harbor（`172.18.0.0/16`）、cokernel（`172.19`）等其它网桥上的容器仍被拒绝。
3. `HOST` 配置（默认 `127.0.0.1`）：bridge 模式下 compose 显式设 `HOST=0.0.0.0`（容器内监听），
   对外暴露由 `ports: 127.0.0.1:8787:8787` 的绑定地址控制。**不要**在 bridge 模式下用 `HOST=127.0.0.1`
   （容器 loopback 无法被端口映射转发）；也**不要**用 host 网络。
4. 转发加固（行为契约）：
   - 透传 `accept`、`content-type`、`mcp-session-id`（双向）；
   - **两个阶段都不许裸 500**：fetch 阶段与 body 消费阶段的失败统一映射为
     `502 {error:"upstream_unreachable", detail}` 或 `504 {error:"upstream_timeout"}`；
     上游非 2xx 原样透传状态码与 body；
   - `detail` 只暴露错误类别（`err.cause.code` 优先，如 ECONNREFUSED/UND_ERR_SOCKET，否则 `err.name`），
     完整 message 只进服务端日志，避免向调用方泄露内部主机与端口；
   - 超时默认 600s，可用 `UPSTREAM_TIMEOUT_MS` 覆盖（1s..3600s）。取值理由：sync 工具 ≤15s、
     background 立即返回，而 `publish_changes` 的 git push 无上界。**GET 的 SSE 长连也受同一上限约束**，
     依赖长连的部署应显式设 `UPSTREAM_TIMEOUT_MS=3600000`；
   - **GET /mcp 保持流式透传**（SSE 增量语义），该路径 body 阶段出错只能表现为流中断，属可接受降级；
   - 不向上游转发 `authorization`：避免把 Bearer 令牌扩散到执行机日志。
   - **runner 侧另有认证**（M5）：网关转发时附加 `x-gwm-runner-secret`（timing-safe 比较），
     runner 未配置密钥时 fail-closed 拒绝启动（仅本机调试可 `RUNNER_ALLOW_NO_AUTH=1`）。
   - **GET `/mcp` 与 POST 同等鉴权**：两者都会到达执行器，不能一个要令牌一个不要。

## Alternatives considered

- **host 网络**（本 ADR 的初版方案）：实现最省事，容器 loopback 直接等于宿主 loopback。
  **已否决**：实测宿主 loopback 上还有 harbor 管理面（`127.0.0.1:8081/8444/8445/8446`）、
  `docker-proxy`（8090/18080）、sing-box（8443）等服务；而工具进程是模型驱动的，
  一旦被提示注入，就能横向探测/打击这些只信任 localhost 的服务。安全收益远超那一步复杂度。
- **ssh `GatewayPorts clientspecified` + 隧道直接绑 `172.30.0.1`**：更少组件，但要改 VPS sshd 全局策略
  （允许客户端绑非 loopback 端口），故障面与权限面都比“一个 socat 单元”大。
- **容器内跑 socat/nginx 中转到 host-gateway**：多一层镜像依赖，收益只是省一个宿主单元。

## Consequences

- 正向：可达面收敛为“仅 gateway 容器 → 仅 runner 端口”；gateway 恢复 bridge 网络隔离；
  `HOST` 语义明确（容器内 0.0.0.0 + 宿主侧 127.0.0.1 绑定）；错误可诊断（502/504 + 根因类别）。
- 负向：多一个宿主 systemd 单元（socat，含 `DynamicUser`、`NoNewPrivileges`、`ProtectSystem=strict`）
  + 一条按接口限定的 ufw 放行规则；socat 本身是明文 TCP 中继（只跑在专用网段，目标是本机 loopback）。
- 网络安全前提已实测复核：`172.30.0.0/24` 与现有网段（172.17/172.18/172.19/172.20）不冲突；
  从 `compose_harbor-net` 容器访问宿主 IP 上的临时监听 = BLOCKED，证明接口限定规则是必要且有效的。
- 运维不变式（回归测试 `tests/compose.test.ts` 锁定）：
  1. compose 不得出现 `network_mode: host`；
  2. 必须存在 `runner_net` 与 `172.30.0.0/24`；
  3. `ports` 必须是 `127.0.0.1:8787:8787`；
  4. relay 单元必须绑 `172.30.0.1` 且带 `NoNewPrivileges=yes`；
  5. ufw 放行必须**同时限定接口与目的地址**（`in on br-*` + `to 172.30.0.1 port 9000`），
     否则对其它网桥/其它宿主端口也生效（`tests/compose.test.ts` 与 `scripts/verify-live.sh` 双向锁定）。
