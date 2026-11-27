#!/bin/bash
set -uo pipefail

# Stops the running CPA release CLI_PROXY_API_HOME names, then runs it again in this window, as
# cli-proxy-api-start.command does. CPA keeps quota cooldowns in memory until it restarts.
if [[ -z "${CLI_PROXY_API_HOME:-}" ]]; then
  echo "CLI_PROXY_API_HOME is not set. Run the bootstrap first."
  status=1
else
  bin="$CLI_PROXY_API_HOME/cli-proxy-api"
  pids=$(pgrep -f -- "^$bin( |$)" || true)
  if [[ -n "$pids" ]]; then
    echo "Stopping cli-proxy-api ($pids)..."
    kill $pids
    # 10 s covers a graceful shutdown; anything left is killed.
    for _ in $(seq 40); do pgrep -f -- "^$bin( |$)" >/dev/null || break; sleep 0.25; done
    pkill -9 -f -- "^$bin( |$)" || true
  fi
  "$bin" -config "$CLI_PROXY_API_HOME/config.yaml"
  status=$?
fi

echo
read -r -p "Press Enter to close..." _
exit "$status"
