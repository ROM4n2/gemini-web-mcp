# 指南手册：把 Gemini 接到你自己的机器（gemini-web-mcp）

> 版本：包含 runner 的 GET SSE 支持（`feat/get-mcp-sse` 之后）。本手册面向“使用者”；
> 部署细节见 `docs/deploy-vps1.md`，安全边界见 `docs/adr/0003-oauth-refresh-token.md` 与 `docs/adr/0004-gateway-runner-transport.md`。

## 1. 它是什么

```
Gemini（网页 / IDE 自定义应用）
   |  HTTPS  OAuth 2.1 + DCR + PKCE
   v
VPS 上的网关（Hono: /mcp + /oauth/*）        <- 唯一公网入口，持有令牌、限速、管理员门禁
   |  SSH 反向隧道 -> 本机 socat 中继 -> 127.0.0.1:9000
   v
你电脑上的 runner（共享密钥校验 + 操作审计）
   |
   v
D:\Code 里的真实文件、git、powershell、cmd
```

- 公网只暴露一个网关；runner 只监听本机回环地址，不经公网。
- 模型看到的效果 = **你当前用户**在该目录下的真实权限（有意设计，见第 9 节）。

## 2. 前置条件（一次性）

1. VPS 上网关与中继在跑：
   ```bash
   ssh vps1 'cd /srv/gemini-web-mcp && docker compose ps'
   ssh vps1 'systemctl is-active gemini-runner-relay'
   ```
2. 本机两个计划任务在跑：
   ```powershell
   Get-ScheduledTask -TaskName gwm-runner,gwm-runner-tunnel | Select-Object TaskName,State
   (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:9000/healthz).Content
   ```
   期望：{"status":"ok","role":"runner","root":"D:\\Code","auth":true}
3. VPS `.env` 含 `UPSTREAM_MCP_URL=http://172.30.0.1:9000` 与 `RUNNER_SHARED_SECRET`（与本机 `%LOCALAPPDATA%\gwm\secret.txt` 一致）。

## 3. 连接步骤（Gemini 侧）

1. Gemini → 设置 → **已连接的应用 / 自定义应用（MCP）** → 添加自定义应用。
2. 名称随意；URL 填：
   ```
   https://mcp.xn--my-qc1d4t.world/mcp
   ```
3. 浏览器自动打开授权页 → 输入**管理员口令** → 点“允许”。
4. 回到 Gemini 应直接列出 7 个工具。随便让模型调用一个验证，例如：
   - “列出 D:\Code 下的工作区”（`workspace_sync`）
   - “在我电脑上运行 hostname”→ `shell_exec`，参数形如 `{mode:'sync', workspace:'gemini-web-mcp', args:['cmd','/c','hostname']}`，应返回**你本机**的主机名

> 限速：网关内部 `/admin/login` 为 5 次/分钟（nginx 边缘另有 12 次/分钟）。连续点重试会短暂回到登录页，等 60 秒即可。

## 4. 你会得到 7 个工具

| 工具 | 作用 |
|---|---|
| `workspace_sync` | 列出 / 同步工作区 |
| `code_read` | 读文件、列目录 |
| `code_edit` | 写入 / 替换文件内容 |
| `shell_exec` | 在本机执行命令（argv 形式，无 shell） |
| `stage_change` | 暂存变更（git add） |
| `publish_changes` | 提交并推送（受保护分支禁止直推） |
| `github_inspect` | 查仓库 / PR / issue（需要 `GH_TOKEN`） |

## 5. 曾经踩过的坑（已全部修复，供排障对照）

| 现象 | 根因 | 现在的状态 |
|---|---|---|
| `{"error":"invalid_client"}` | Gemini 缓存了旧部署的 `client_id`，新库里不存在 | 未知 id 按受信回调域即时建档（沿用原 id） |
| “无法关联此账号”（后端 `client mismatch`） | 补登记时错误地生成了新 id | 改为沿用出示的 id，不再另造 |
| `invalid_request: redirect_uri not registered` | Gemini 轮换了回调 URL 末端 ID | 已知 client 在受信域内自动补登新 URI |
| 授权通过、工具清单也回来了，界面仍“无法关联” | runner 对 `GET /mcp` 返回 405，客户端打不开事件通道 | **runner 现在返回 `200 text/event-stream`**（keep-alive 空流） |

## 6. 连接成功后怎么验证

1. 本机审计（每次 `tools/call` 一行）
   ```powershell
   Get-Content "$env:LOCALAPPDATA\gwm\audit.jsonl" -Tail 5
   ```
2. VPS 体检
   ```bash
   ssh vps1 'cd /srv/gemini-web-mcp && bash scripts/verify-live.sh'
   ```
3. 端到端冒烟（在仓库根目录执行；会临时建一个 client 走完整 OAuth 流程）
   ```powershell
   $env:GWM_BASE_URL='https://mcp.xn--my-qc1d4t.world'
   $env:GWM_ADMIN_PASSWORD = ssh vps1 'sed -n "s/^ADMIN_PASSWORD=//p" /root/.gwm-admin-secret'
   node scripts/smoke-upstream.mjs
   ```

## 7. 日常维护

| 事项 | 命令 / 位置 |
|---|---|
| 看服务状态 | `ssh vps1 'docker compose ps'`、`Get-ScheduledTask gwm-runner,gwm-runner-tunnel` |
| 看错误 | `ssh vps1 'docker logs --since 30m gemini-web-mcp-gateway'` |
| 审计文件 | `%LOCALAPPDATA%\gwm\audit.jsonl`（30 天 / 20000 行 / 5MB，自动清理最旧） |
| 升级代码 | 本机 `git pull` + `npm run build`，重跑 `install-local-runner.ps1`；VPS 重建镜像并重建 gateway |
| 轮换管理员口令 | 见 `docs/handoff.md` §8（同时吊销全部会话与令牌） |
| 轮换 runner 密钥 | 本机用 `-RunnerSecret` 重跑 installer，VPS 同步 `.env` 后 `docker compose up -d --force-recreate gateway` |
| 长连超时 | 若要在 Gemini 保持长连，VPS `.env` 设 `UPSTREAM_TIMEOUT_MS=3600000`（默认 600000；网关对 GET 流是硬截止） |

## 8. 停用与回滚

```powershell
# 仅停本机执行器（保留审计与密钥）
.\scripts\install-local-runner.ps1 -Uninstall
# 彻底停用并删除密钥
.\scripts\install-local-runner.ps1 -Uninstall -Purge
```

```bash
# 退回“容器内执行”（不需要重建镜像）
ssh vps1 'cd /srv/gemini-web-mcp && sed -i "/^UPSTREAM_MCP_URL=/d;/^RUNNER_SHARED_SECRET=/d" .env && docker compose up -d --force-recreate gateway'
# 整站回滚到上一镜像
ssh vps1 'docker tag gemini-web-mcp:prev gemini-web-mcp:local && cd /srv/gemini-web-mcp && docker compose up -d --force-recreate gateway'
```

## 9. 安全边界（务必知道）

- 模型可以调用 `powershell -Command ...`，所以**等价于你自己的用户权限**；`WORKSPACES_DIR` 越小越安全。
- runner 无密钥时**拒绝启动**；GET 与 POST `/mcp` 都要求共享密钥；网关向上游转发时**从不携带**你的 `authorization`。
- 令牌只以 SHA-256 存储；refresh 轮换 + 重放即吊销整个令牌家族。
- 审计只记录工具名、参数摘要（键名脱敏 + 自由文本令牌擦除）与耗时，**不记录文件内容**。
