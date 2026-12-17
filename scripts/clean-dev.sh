#!/usr/bin/env bash
# Stop stale Prism development listeners before restarting Tauri dev.

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "$ROOT_DIR"

if ! command -v lsof >/dev/null 2>&1; then
  echo '[prism] dev:clean requires lsof to identify local listeners' >&2
  exit 1
fi

listeners() {
  lsof -nP -a -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null || true
}

belongs_to_prism() {
  local port="$1" pid="$2" cwd command_line
  cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p') || return 1
  command_line=$(ps -p "$pid" -o command= 2>/dev/null) || return 1
  case "$port" in
    1420) [[ "$cwd" == "$ROOT_DIR" && "$command_line" == *"/node_modules/"*vite* ]] ;;
    8765) [[ "$cwd" == "$ROOT_DIR/python" && "$command_line" == *prism-sidecar* ]] ;;
  esac
}

# Check both ports first so a conflicting process is never interrupted.
for port in 1420 8765; do
  for pid in $(listeners "$port"); do
    if ! belongs_to_prism "$port" "$pid"; then
      echo "[prism] port $port is in use by a process outside this Prism dev session (PID $pid)" >&2
      exit 1
    fi
  done
done

for port in 1420 8765; do
  for pid in $(listeners "$port"); do
    if belongs_to_prism "$port" "$pid"; then
      echo "[prism] stopping stale dev listener on port $port (PID $pid)"
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
done

for _ in 1 2 3 4 5; do
  if [[ -z "$(listeners 1420)" && -z "$(listeners 8765)" ]]; then
    exec npm run tauri:dev
  fi
  sleep 1
done

echo '[prism] a dev port is still occupied after shutdown' >&2
exit 1
