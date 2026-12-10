# 本机执行器（runner）运行手册

> 适用：ADR 0004 拓扑。目标是把 7 个 MCP 工具的执行位置从 VPS 容器搬到你自己的 Windows 电脑，
> 同时保持“公网入口 + 认证 + 限速”仍在 VPS。**任何失败都可一条命令退回容器内执行。**

## 链路

```
Gemini → https://mcp.<domain> → nginx vhost → gateway 容器(172.30.0.x)
      → 172.30.0.1:9000 [宿主 socat 中继]
      → 127.0.0.1:9000 [SSH 反向隧道，本机发起]
      → 本机 runner(127.0.0.1:9000, 共享密钥校验) → 工具在本机执行
```

## 一次性安装（本机，管理员或普通用户均可）

```powershell
cd D:\Code\gemini-web-mcp
npm run build
.\scripts\install-local-runner.ps1 -WorkspacesDir 'D:\Code' -VpsHost vps1 `
  -RunnerSecret '<32+ 字符随机串>' -AuditRetentionDays 30
```

安装脚本会：
1. 写 `%LOCALAPPDATA%\gwm\secret.txt`（icacls 仅当前用户可读）与 `config.json`；
2. 注册四个计划任务：
   - `gwm-runner`：登录即启动；**node 以独立进程启动**（`Start-Process`），监督循环在 node 退出后 3s 重启；
   - `gwm-runner-tunnel`：断线指数退避重连，最长 60s；
   - `gwm-runner-guard` / `gwm-runner-tunnel-guard`：每 5 分钟看门狗，任务不在 Running（或 runner 的 node 进程消失）就拉起；
3. 立即启动并打印 `/healthz` 结果。

> 为什么 node 要独立进程：直接 `&` 调用时 node 与控制台同组，控制台事件（关闭窗口/Ctrl+C → 退出码 `0xC000013A`）
> 会把它一起杀掉，计划任务停在 Ready、网关随后只能 502。独立进程 + 看门狗是双保险。
> node 的 stdout/stderr 分别落在 `%LOCALAPPDATA%\gwm\runner.out.log` / `runner.err.log`（每次启动重写），
> 监督循环的事件记在 `runner.log`。

升级：代码更新后 `npm run build` 并**重跑一次 installer**（它会刷新 `config.json` 里的 node/pwsh 绝对路径）；

卸载：`./scripts/install-local-runner.ps1 -Uninstall`（保留数据与日志）；
`-Uninstall -Purge` 会额外删除共享密钥与配置（彻底停用请用这个）。

> runner 未读到密钥会**拒绝启动**（fail-closed），只在本机调试时才用 `RUNNER_ALLOW_NO_AUTH=1`。

## 启用（VPS，一次）

```bash
# .env 追加两行后重建 gateway
ssh vps1 'cd /srv/gemini-web-mcp && grep -q "^UPSTREAM_MCP_URL=" .env || cat >> .env <<EOF
UPSTREAM_MCP_URL=http://172.30.0.1:9000
RUNNER_SHARED_SECRET=<与安装时相同的随机串>
EOF'
ssh vps1 'cd /srv/gemini-web-mcp && docker compose up -d --force-recreate gateway'
```

验证：

```bash
# 公网全链路（本机执行）
GWM_BASE_URL=https://mcp.<domain> \
GWM_ADMIN_PASSWORD="$(ssh vps1 'sed -n s/^ADMIN_PASSWORD=//p /root/.gwm-admin-secret')" \
node scripts/smoke-upstream.mjs
```

再确认“真的在本机跑”：让 Gemini 调 `shell_exec`（argv: `["cmd","/c","cd"]`）应返回本机路径；
或看本机审计 `%LOCALAPPDATA%\gwm\audit.jsonl` 是否新增一行。

## 回滚（立即生效，不用重建镜像）

```bash
ssh vps1 'cd /srv/gemini-web-mcp && sed -i "/^UPSTREAM_MCP_URL=/d;/^RUNNER_SHARED_SECRET=/d" .env && docker compose up -d --force-recreate gateway'
```

本机侧可继续保留计划任务（无人调用即空闲），或 `install-local-runner.ps1 -Uninstall`。

## 审计与保留

- 文件：`%LOCALAPPDATA%\gwm\audit.jsonl`，每次 `tools/call` 一行 JSON（时间、工具名、参数摘要 len+首 200 字符、耗时、是否报错）。
- **自动清理最旧**：超过 `RUNNER_AUDIT_RETENTION_DAYS`（默认 30 天）、或超过 `RUNNER_AUDIT_MAX_LINES`（20000）、
  或超过 `RUNNER_AUDIT_MAX_BYTES`（5MB）即从最旧开始丢弃；每 100 次写入或单次写入后超限时整理。
- 关闭审计：`RUNNER_AUDIT=off`（不推荐，出问题后无法追溯）。

## 排障

| 现象 | 检查 |
|---|---|
| `/mcp` 返回 502 upstream_unreachable | 本机：`curl http://127.0.0.1:9000/healthz`；VPS：`ss -ltn \| grep 9000`、`systemctl status gemini-runner-relay` |
| 返回 401 unauthorized 且 body 为 `{"error":"unauthorized"}` | 共享密钥不一致（gateway `.env` 与 `secret.txt`） |
| 隧道反复重连 | `%LOCALAPPDATA%\gwm\runner-tunnel.log`；确认 VPS 上 `sshd` 允许 forwarding（默认允许 loopback） |
| 工具报 `sandbox: none` | 正常：Windows 无 bwrap；路径围栏与 env 白名单仍生效 |
| 想确认某次调用 | `%LOCALAPPDATA%\gwm\audit.jsonl` 最后一行 |
| 审计写失败（磁盘满/文件被占用） | 日志有 `audit append failed (ignored)`，**工具调用仍成功**（审计是旁路） |
| Gemini 在 initialize 后打开 GET /mcp | 正常：runner 现在返回 `200 text/event-stream`（只发 keep-alive 注释的合规空流），不再是 405 |

## 安全须知（必须知道）

- 模型能力 = **你当前用户的权限**（按你的选择 2a）。`shell_exec` 只收 argv、无 shell、env 白名单，
  但可调用 `powershell -Command …` 读取你可读的任何文件；路径围栏只保护 `cwd` 与 `code_read`/`code_edit`。
- 因此：`WORKSPACES_DIR` 越小越好（本次按你的选择为 `D:\Code`）；不要在会话期间把敏感文件放在该树下。
- 停止使用时：VPS 删 `UPSTREAM_MCP_URL` + 本机 `-Uninstall`，两层都要关。
