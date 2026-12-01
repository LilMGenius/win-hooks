// POSIX launch environments, kept as separate cells: a fresh terminal reads the login-shell
// startup file, while a desktop launch inherits the graphical session's environment, which on
// Linux is the systemd user manager's (environment.d) and on macOS is launchd's. Each branch owns
// its own files; the Linux branch never reads or writes macOS files and the reverse.
// The startup file is never rewritten: one marked block is appended, found anywhere in the file
// (Arcadea PR #1: a read capped at 8 KiB missed content further in), and a guard keeps PATH free
// of duplicates when several files source each other.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export const BLOCK_BEGIN = "# >>> agenv path >>>"
export const BLOCK_END = "# <<< agenv path <<<"
export const LAUNCH_AGENT_LABEL = "agenv-path"

const shellQuote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'"

function block(dir) {
  return [BLOCK_BEGIN, "case \":$PATH:\" in *:" + shellQuote(dir) + ":*) ;; *) PATH=" + shellQuote(dir) + "\":$PATH\"; export PATH ;; esac", BLOCK_END, ""].join("\n")
}

// bash reads the first of these that exists for a login shell; creating ~/.bash_profile beside an
// existing ~/.profile would silently stop ~/.profile from being read (Arcadea PR #2).
function bashLoginFile(home, platform) {
  for (const f of [".bash_profile", ".bash_login", ".profile"]) if (existsSync(path.join(home, f))) return path.join(home, f)
  return path.join(home, platform === "darwin" ? ".bash_profile" : ".profile")
}

function loginFiles({ platform, home, shell }) {
  const files = new Set()
  if (path.basename(shell ?? "") === "zsh") files.add(path.join(home, ".zprofile"))
  else files.add(bashLoginFile(home, platform))
  // macOS ships zsh as the login shell and bash beside it; both are covered so switching shells
  // keeps the command.
  if (platform === "darwin") { files.add(path.join(home, ".zprofile")); files.add(bashLoginFile(home, platform)) }
  return [...files]
}

function desktopFile({ platform, home, dir }) {
  if (platform === "linux") {
    // Files apply in name order and Ubuntu's 99-environment.conf sets PATH outright from
    // /etc/environment (measured 2026-11-03 on 24.04), so this one sorts after it and after 990-snapd.
    return { file: path.join(home, ".config", "environment.d", "995-agenv-path.conf"), content: "PATH=" + dir + ":${PATH}\n", kind: "write" }
  }
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key><string>" + LAUNCH_AGENT_LABEL + "</string>",
    "  <key>ProgramArguments</key>",
    "  <array><string>/bin/sh</string><string>-c</string><string>launchctl setenv PATH " + shellQuote(dir) + ":$(launchctl getenv PATH || echo /usr/bin:/bin:/usr/sbin:/sbin)</string></array>",
    "  <key>RunAtLoad</key><true/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n")
  return { file: path.join(home, "Library", "LaunchAgents", LAUNCH_AGENT_LABEL + ".plist"), content: plist, kind: "write" }
}

export function planPosixPath({ platform, home, dir, shell }) {
  if (platform !== "linux" && platform !== "darwin") throw new Error("posix-path has no branch for " + platform)
  const actions = []
  const failures = []
  const read = (file) => {
    try {
      return { text: existsSync(file) ? readFileSync(file, "utf8") : null }
    } catch (e) {
      failures.push({ file, code: e.code ?? "EREAD", reason: "could not read " + file })
      return null
    }
  }
  for (const file of loginFiles({ platform, home, shell })) {
    const r = read(file)
    if (!r || r.text?.includes(BLOCK_BEGIN)) continue
    actions.push({ file, kind: "append", content: (r.text && !r.text.endsWith("\n") ? "\n" : "") + block(dir) })
  }
  const desk = desktopFile({ platform, home, dir })
  const d = read(desk.file)
  if (d && d.text !== desk.content) actions.push(desk)
  return { platform, dir, actions, failures, status: failures.length ? "failed" : actions.length ? "planned" : "satisfied" }
}

export function applyPlan(plan) {
  const written = []
  for (const a of plan.actions) {
    // A directory agenv creates is private: under Ubuntu's umask 0002 a new ~/.config would be
    // group-writable, and systemd user-service installers refuse a unit path below one.
    for (const d of missingDirs(path.dirname(a.file))) { mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700) }
    writeFileSync(a.file, a.content, a.kind === "append" ? { flag: "a" } : undefined)
    written.push(a.file)
  }
  return { written, failures: plan.failures, status: plan.failures.length ? "failed" : "changed" }
}

function missingDirs(dir) {
  const out = []
  for (let d = dir; !existsSync(d); d = path.dirname(d)) out.unshift(d)
  return out
}

// The command lines that observe each launch context. A fresh terminal is a login shell started
// with a cleared environment, so nothing of the caller's PATH leaks in; a desktop launch on Linux
// is a transient unit of the systemd user manager after it re-reads environment.d, which is how a
// desktop shell starts applications.
export function terminalProbe({ shell = "/bin/bash", home, user, command }) {
  return ["/usr/bin/env", "-i", "HOME=" + home, "USER=" + user, "LOGNAME=" + user, "SHELL=" + shell, "TERM=dumb", "PATH=/usr/bin:/bin", shell, "-lc", "command -v " + shellQuote(command) + " && " + shellQuote(command) + " --version"]
}

// The desktop probe launches a real desktop entry through GLib's launcher (gio launch) from inside
// a transient unit of the systemd user manager, so the entry is parsed the way a desktop shell
// parses it and runs with the session environment; its output lands in a file it then prints.
// The entry and the output file carry the agenv- prefix and are removed afterwards.
export function desktopProbe({ command }) {
  if (!/^[A-Za-z0-9._-]+$/.test(command)) throw new Error("command name is not a plain file name: " + command)
  const out = "/var/tmp/agenv-desktop-probe.out"
  const runner = "/var/tmp/agenv-desktop-probe.sh"
  const entry = "$HOME/.local/share/applications/agenv-desktop-probe.desktop"
  const exec = "/bin/sh -c \"{ command -v " + command + " && " + command + " --version; } > " + out + " 2>&1\""
  const script = [
    "rm -f " + out,
    "trap 'rm -f \"" + entry + "\" " + runner + " " + out + "' EXIT",
    "mkdir -p \"$HOME/.local/share/applications\"",
    "printf '%s\\n' '[Desktop Entry]' 'Type=Application' 'Name=agenv desktop probe' " + shellQuote("Exec=" + exec) + " 'NoDisplay=true' > \"" + entry + "\"",
    "printf '%s\\n' 'gio launch \"$1\" || exit 1' 'i=0' 'while [ ! -s " + out + " ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done' > " + runner,
    "systemctl --user daemon-reload || exit 1",
    "systemd-run --user --wait --quiet --collect -- /bin/sh " + runner + " \"" + entry + "\" || exit 1",
    "cat " + out,
  ].join("\n")
  return ["/bin/sh", "-c", script]
}
export function classify(context, { exit, stdout }, dir) {
  const [found, version] = String(stdout ?? "").trim().split("\n")
  if (exit !== 0 || !found) return { context, status: "failed", reason: "the " + context + " launch does not find the command" }
  if (path.posix.dirname(found) !== dir) return { context, status: "conflict", selected: found, reason: "another installation wins in the " + context + " launch" }
  return { context, status: "satisfied", selected: found, version: version ?? null }
}
