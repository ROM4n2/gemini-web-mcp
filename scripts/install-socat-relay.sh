#!/usr/bin/env bash
# 在 VPS 上安装 runner 中继：172.30.0.1:9000（专用 docker 网络网关）→ 127.0.0.1:9000（SSH 反向隧道）。
# 为什么需要它：gateway 容器在 bridge 网络里，容器 loopback ≠ 宿主 loopback；
# 用中继把“可达面”收敛成容器能碰到的唯一宿主端口，避免 host 网络暴露宿主全部 loopback 服务（ADR 0004）。
# 前置：docker compose up 已创建 gemini-web-mcp_runner_net。
# 幂等：unit 仅在内容变化时重写；ufw 规则重复添加会被 ufw 去重。
set -euo pipefail

UNIT=/etc/systemd/system/gemini-runner-relay.service
NETWORK=${GWM_RELAY_NETWORK:-gemini-web-mcp_runner_net}
LISTEN_IP=${GWM_RELAY_LISTEN_IP:-172.30.0.1}
LISTEN_PORT=${GWM_RELAY_LISTEN_PORT:-9000}
UPSTREAM=${GWM_RELAY_UPSTREAM:-127.0.0.1:9000}

command -v socat >/dev/null || { echo 'socat is required (apt-get install -y socat)'; exit 1; }

NET_ID=$(docker network inspect "$NETWORK" --format '{{.Id}}' 2>/dev/null || true)
if [ -z "$NET_ID" ]; then
  echo "FAIL network $NETWORK not found — run 'docker compose up -d' first"; exit 1
fi
IFACE="br-${NET_ID:0:12}"

TMP=$(mktemp)
cat > "$TMP" <<UNIT_EOF
[Unit]
Description=gemini-web-mcp runner relay ($LISTEN_IP:$LISTEN_PORT -> $UPSTREAM)
After=network-online.target docker.service
Wants=network-online.target

[Service]
ExecStart=/usr/bin/socat -d TCP-LISTEN:$LISTEN_PORT,bind=$LISTEN_IP,fork,reuseaddr TCP:$UPSTREAM
Restart=always
RestartSec=3
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
UNIT_EOF

if ! cmp -s "$TMP" "$UNIT"; then
  install -m 0644 "$TMP" "$UNIT"
  systemctl daemon-reload
  systemctl enable gemini-runner-relay.service >/dev/null
  systemctl restart gemini-runner-relay.service
  echo "unit updated and restarted"
else
  systemctl enable --now gemini-runner-relay.service >/dev/null
  echo "unit unchanged"
fi
rm -f "$TMP"

# 宿主 ufw 默认 deny incoming：必须只对“专用网桥接口 + 目标 172.30.0.1 + 9000/tcp”放行，
# 这样只有 gateway 容器能连中继，harbor/cokernel 等其他网桥上的容器仍被拒（ADR 0004 不变式）。
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  ufw allow in on "$IFACE" to "$LISTEN_IP" port "$LISTEN_PORT" proto tcp comment 'gwm runner relay' >/dev/null
  echo "ufw: allow in on $IFACE -> :$LISTEN_PORT"
else
  echo "WARN ufw not active — ensure host firewall allows $IFACE:$LISTEN_PORT only"
fi

sleep 1
if ! ss -ltn | grep -q "$LISTEN_IP:$LISTEN_PORT"; then
  echo "FAIL relay not listening (journalctl -u gemini-runner-relay -n 50)"; exit 1
fi
echo "PASS relay listening on $LISTEN_IP:$LISTEN_PORT -> $UPSTREAM (iface $IFACE)"
