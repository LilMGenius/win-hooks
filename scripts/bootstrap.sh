#!/usr/bin/env bash
# Installs pwsh 7 if missing, then delegates to scripts/bootstrap.ps1 (single source of truth).
#   ./scripts/bootstrap.sh -DryRun -DataRoot <profile checkout>
#   AGENV_DATA_ROOT=<profile checkout> ./scripts/bootstrap.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '%s\n' "$*"; }

# The profile is named by -DataRoot or AGENV_DATA_ROOT, the same two routes bootstrap.ps1 reads.
DATA_ROOT="${AGENV_DATA_ROOT:-}"
prev=""
for arg in "$@"; do
  if [ "$prev" = "-DataRoot" ]; then DATA_ROOT="$arg"; fi
  prev="$arg"
done

NAME="$(node -e 'process.stdout.write(require(process.argv[1]).name)' "$REPO_ROOT/manifest.json" 2>/dev/null || echo bootstrap)"
say "=== $NAME bootstrap (posix)  app=$REPO_ROOT  data=${DATA_ROOT:-<none>}"

# ---- prerequisites ----------------------------------------------------------
missing=0
for t in node npm git; do
  if command -v "$t" >/dev/null 2>&1; then say "[ OK ] found $t"; else say "[FAIL] missing $t"; missing=1; fi
done

if ! command -v pwsh >/dev/null 2>&1; then
  say "[ .. ] pwsh 7 not found"
  if command -v brew >/dev/null 2>&1; then
    say "[ .. ] installing powershell via homebrew"
    brew install --cask powershell
  else
    say "[FAIL] install PowerShell 7 first: https://learn.microsoft.com/powershell/scripting/install/installing-powershell"
    exit 1
  fi
fi
say "[ OK ] pwsh $(pwsh -NoProfile -Command '$PSVersionTable.PSVersion.ToString()')"

if [ "$missing" = "1" ]; then
  say "[FAIL] install the missing prerequisites above (macOS: brew install node git), then re-run"
  exit 1
fi

# ---- claude code ------------------------------------------------------------
if ! command -v claude >/dev/null 2>&1; then
  say "[ .. ] installing Claude Code CLI"
  curl -fsSL https://claude.ai/install.sh | bash || say "[SKIP] claude install failed; install manually"
fi

# ---- cli-proxy-api ----------------------------------------------------------
# Only the download hint lives here, because the binary cannot be fetched for the
# user. Creating the directory, setting the variable, and persisting PATH all run
# in bootstrap.ps1 so the two entrypoints cannot disagree about the location; the
# path is read from the manifest rather than repeated.
if [ -n "$DATA_ROOT" ]; then
  PROFILE="$(cd "$DATA_ROOT" && pwd)/manifest.json"
  CPA_HOME="$(node -e 'const m=require(process.argv[1]);process.stdout.write((m.env.CLI_PROXY_API_HOME_POSIX||m.env.CLI_PROXY_API_HOME).replace("{HOME}",process.env.HOME))' "$PROFILE" 2>/dev/null || echo "$HOME/cli-proxy-api")"
  CPA_RUN="$(node -e 'process.stdout.write(require(process.argv[1]).cliProxyApi.runPosix)' "$PROFILE" 2>/dev/null || echo 'cli-proxy-api -config "$CLI_PROXY_API_HOME/config.yaml"')"
fi
if [ -n "$DATA_ROOT" ] && [ ! -x "$CPA_HOME/cli-proxy-api" ]; then
  say "[NOTE] download the matching release from https://github.com/router-for-me/CLIProxyAPI/releases"
  say "       extract it into $CPA_HOME, then run:"
  say "       $CPA_RUN"
fi

# ---- delegate ---------------------------------------------------------------
say "=== delegating to bootstrap.ps1"
exec pwsh -NoProfile -File "$REPO_ROOT/scripts/bootstrap.ps1" "$@"
