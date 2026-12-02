# Sourced by every non-interactive bash a runner session starts (the launcher sets BASH_ENV to this file, src/machines/session.mjs
# launchFile). A runner runs many agent sessions as node.exe and claude.exe, so a kill by image name or by filter ends all of them:
# on 2026-12-03 at 01:33:45 KST a child session of one unit ran `pkill -f "node server.js" || taskkill //F //IM node.exe`, Git Bash
# had no pkill, and every session on the runner stopped mid-turn. taskkill by PID still passes through.
__runner_guard_refuse() { printf '%s: refused on this shared runner: every session here runs node.exe and claude.exe, so a kill by image name or filter ends them all. Kill your own process by its PID (taskkill //PID <pid> //T //F, or kill <pid>).\n' "$1" >&2; return 1; }
__runner_guard_taskkill() {
  local a
  for a in "$@"; do
    case "${a,,}" in
      /im|//im|-im|/im:*|//im:*|/fi|//fi|-fi) __runner_guard_refuse taskkill; return 1 ;;
    esac
  done
  command taskkill "$@"
}
taskkill() { __runner_guard_taskkill "$@"; }
taskkill.exe() { __runner_guard_taskkill "$@"; }
killall() { __runner_guard_refuse killall; }
export -f __runner_guard_refuse __runner_guard_taskkill taskkill taskkill.exe killall 2>/dev/null
