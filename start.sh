#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

PORT="${PORT:-8787}"

pkill -f "wrangler dev" >/dev/null 2>&1 || true
sleep 1

setsid env CI=1 WRANGLER_SEND_METRICS=false \
  npx wrangler dev --ip 0.0.0.0 --port "$PORT" \
  > /tmp/wrangler.log 2>&1 < /dev/null &

sleep 6
if curl -fsS "http://127.0.0.1:${PORT}/api/health" > /dev/null; then
  echo "已启动：http://0.0.0.0:${PORT}（日志 /tmp/wrangler.log）"
else
  echo "启动失败，查看 /tmp/wrangler.log" >&2
  tail -30 /tmp/wrangler.log >&2 || true
  exit 1
fi
