#!/bin/sh
set -eu

# 启动自检：报告沙箱可用性；strict 模式下 bwrap 不可用将直接拒绝启动（fail-closed）
if command -v bwrap >/dev/null 2>&1 && bwrap --unshare-user --dev-bind / / --tmpfs /tmp true >/dev/null 2>&1; then
  echo '[sandbox] bwrap probe: OK'
  SANDBOX_READY=1
else
  echo '[sandbox] bwrap probe: UNAVAILABLE (container needs seccomp=unconfined and/or SYS_ADMIN)' >&2
  SANDBOX_READY=0
fi

if [ "${SANDBOX_STRICT_ISOLATION:-true}" = "true" ] && [ "$SANDBOX_READY" = "0" ]; then
  echo '[sandbox] strict isolation requested but bwrap unusable — refusing to start (set SANDBOX_STRICT_ISOLATION=false to run degraded)' >&2
  exit 1
fi

exec node dist/index.js