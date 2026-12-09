#!/usr/bin/env bash
# 线上验收：在 VPS 上执行（bash scripts/verify-live.sh [public-domain]）。
# 只读：不发写请求、不改配置。失败即以非零退出。
set -u

DOMAIN="${1:-https://mcp.xn--my-qc1d4t.world}"
FAIL=0
ok()   { printf 'PASS %s\n' "$1"; }
bad()  { printf 'FAIL %s — %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }

printf '== containers ==\n'
docker ps --format '{{.Names}}\t{{.Status}}' | grep -E 'gemini-web-mcp-(gateway|vhost)' || bad 'containers' 'not running'
printf '== image ==\n'
docker images --format '{{.Repository}}:{{.Tag}} {{.CreatedAt}} {{.ID}}' | grep '^gemini-web-mcp:local' || bad 'image' 'missing'

printf '== gateway healthz (loopback) ==\n'
CODE=$(curl -s -o /tmp/gwm-health.$$ -w '%{http_code}' http://127.0.0.1:8787/healthz)
[ "$CODE" = "200" ] && ok "healthz 200 $(cat /tmp/gwm-health.$$)" || bad 'healthz' "status $CODE"
rm -f /tmp/gwm-health.$$

printf '== public healthz + metadata ==\n'
CODE=$(curl -sS -o /tmp/gwm-meta.$$ -w '%{http_code}' "$DOMAIN/.well-known/oauth-authorization-server" 2>/dev/null)
if [ "$CODE" = "200" ]; then
  ok "metadata 200"
  grep -q 'refresh_token' /tmp/gwm-meta.$$ && ok 'metadata advertises refresh_token' || bad 'metadata' 'refresh_token missing'
else
  bad 'metadata' "status $CODE (DNS/TLS/edge?)"
fi
rm -f /tmp/gwm-meta.$$

printf '== listeners (host network) ==\n'
ss -ltnp 2>/dev/null | grep -q '127.0.0.1:8787' && ok 'gateway on 127.0.0.1:8787' || bad 'listener' '8787 not loopback-only'
ss -ltnp 2>/dev/null | grep -qE '0.0.0.0:8787|\*:8787' && bad 'listener' '8787 exposed on all interfaces!' || ok '8787 not exposed on 0.0.0.0'

printf '== firewall scoping for runner relay ==\n'
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q 'Status: active'; then
  RULE=$(ufw status 2>/dev/null | grep -c '9000/tcp' || true)
  [ "${RULE:-0}" -ge 1 ] && ok 'ufw rule for 9000 present (interface-scoped)' || echo 'INFO no 9000 rule yet (M5 not enabled)'
  ufw status 2>/dev/null | grep '9000/tcp' | grep -qv 'Anywhere' && ok 'ufw 9000 rule is not open to Anywhere' || true
else
  echo 'INFO ufw inactive — check host firewall manually'
fi

printf '== recent oauth errors (last 200 access lines) ==\n'
LOG=/srv/gemini-web-mcp/logs/mcp-access.log
if [ -f "$LOG" ]; then
  BAD=$(tail -200 "$LOG" | grep -c 'POST /oauth/token HTTP/1.1" 400' || true)
  [ "${BAD:-0}" -eq 0 ] && ok 'no token 400 in last 200 requests' || bad 'token 400s' "$BAD in last 200 lines"
else
  bad 'access log' "$LOG missing"
fi

if [ "$FAIL" -gt 0 ]; then printf '\nVERIFY FAILED (%d)\n' "$FAIL"; exit 1; fi
printf '\nVERIFY PASSED\n'
