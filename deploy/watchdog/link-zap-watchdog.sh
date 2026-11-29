#!/bin/sh
set -eu

APP_DIR="/opt/assistente-zap"
PORT="$(grep -E '^PORT=' "$APP_DIR/.env" 2>/dev/null | head -n1 | cut -d= -f2 || true)"
PORT="${PORT:-3000}"
FAIL_FILE="/run/link-zap-watchdog-failures"
LAST_FILE="/run/link-zap-watchdog-last-restart"

if curl -fsS --max-time 5 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
  printf '0\n' > "$FAIL_FILE"
  exit 0
fi

if ! systemctl is-active --quiet assistente-zap; then
  exit 0
fi

FAILURES="$(cat "$FAIL_FILE" 2>/dev/null || printf '0\n')"
case "$FAILURES" in *[!0-9]*|'') FAILURES=0;; esac
FAILURES=$((FAILURES + 1))
printf '%s\n' "$FAILURES" > "$FAIL_FILE"
[ "$FAILURES" -lt 2 ] && exit 0

NOW="$(date +%s)"
LAST="$(cat "$LAST_FILE" 2>/dev/null || printf '0\n')"
case "$LAST" in *[!0-9]*|'') LAST=0;; esac
if [ "$LAST" -gt 0 ] && [ $((NOW - LAST)) -lt 300 ]; then
  exit 0
fi

logger -t assistente-zap-watchdog 'healthcheck falhou duas vezes; reiniciando somente o backend'
systemctl restart assistente-zap --no-block
printf '%s\n' "$NOW" > "$LAST_FILE"
printf '0\n' > "$FAIL_FILE"
