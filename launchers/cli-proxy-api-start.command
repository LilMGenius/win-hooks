#!/bin/bash
set -uo pipefail

if [[ -z "${CLI_PROXY_API_HOME:-}" ]]; then
  echo "CLI_PROXY_API_HOME is not set. Run the bootstrap first."
  status=1
else
  "$CLI_PROXY_API_HOME/cli-proxy-api" -config "$CLI_PROXY_API_HOME/config.yaml"
  status=$?
fi

echo
read -r -p "Press Enter to close..." _
exit "$status"
