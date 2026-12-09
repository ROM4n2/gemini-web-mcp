#!/usr/bin/env bash
# 在 VPS 上安装 runner 中继：172.30.0.1:9000（专用 docker 网络网关）→ 127.0.0.1:9000（SSH 反向隧道）。
# 为什么需要它：gateway 容器在 bridge 网络里，容器 loopback ≠ 宿主 loopback；
# 用中继把“可达面”收敛成容器能碰到的唯一宿主端口，避免 host 网络暴露宿主全部 loopback 服务（ADR 0004）。
# 幂等：重复执行只会在内容变化时重写 unit 并重启。
set -euo pipefail

UNIT=/etc/systemd/system/gemini-runner-relay.service
LISTEN_IP=${GWM_RELAY_LISTEN_IP:-172.30.0.1}
LISTEN_PORT=${GWM_RELAY_LISTEN_PORT:-9000}
UPSTREAM=${GWM_RELAY_UPSTREAM:-127.0.0.1:9000}

command -v socat >/dev/null || { echo 'socat is required (apt-get install -y socat)'; exit 1; }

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

sleep 1
if ss -ltn | grep -q "$LISTEN_IP:$LISTEN_PORT"; then
  echo "PASS relay listening on $LISTEN_IP:$LISTEN_PORT -> $UPSTREAM"
else
  echo "FAIL relay not listening (journalctl -u gemini-runner-relay -n 50)"; exit 1
fi
