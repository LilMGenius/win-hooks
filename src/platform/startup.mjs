// Stable scheduled and service entrypoints. The registered entry (a Task Scheduler task, a systemd
// user unit, a launchd agent) always names one owned shim that never moves; the shim reads a
// pointer file at launch time and starts that version, so an upgrade changes only the pointer and
// the next launch, never the registration. Every registered name carries the agenv- prefix
// (Arcadea 74f646e), a pointer left on a removed version is repointed to the newest version that
// still has its executable (Arcadea 3953190), and stopping ends only the processes the owned entry
// started: another session running the same program is a conflict, never killed.
// Functions return argument arrays rather than running them, so the same definitions run on this
// machine through the runtime or inside a lab guest.
import path from "node:path"

export const PREFIX = "agenv-"

export function ownedName(id) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new Error("startup id must be plain lowercase words joined by hyphens: " + id)
  return PREFIX + id
}

function assertOwned(name) {
  if (typeof name !== "string" || !name.startsWith(PREFIX) || !/^[a-z0-9-]+$/.test(name)) throw new Error("registered names carry the agenv- prefix: " + name)
}

export function layout({ root, name, platform }) {
  assertOwned(name)
  const p = platform === "win32" ? path.win32 : path.posix
  return {
    root,
    versionsDir: p.join(root, "versions"),
    pointer: p.join(root, "versions", "current"),
    shim: p.join(root, platform === "win32" ? name + ".cmd" : name),
    executable: platform === "win32" ? "app.cmd" : "app",
    definitionFile: p.join(root, name + (platform === "win32" ? ".xml" : platform === "linux" ? ".service" : ".plist")),
  }
}

const ownerFlag = (name) => "--agenv-owner " + name

export function shimText(platform, l, name) {
  assertOwned(name)
  if (platform === "win32") {
    return [
      "@echo off",
      "setlocal",
      'set /p AGENV_VERSION=<"' + l.pointer + '"',
      'if not exist "' + l.versionsDir + '\\%AGENV_VERSION%\\' + l.executable + '" exit /b 9',
      '"%ComSpec%" /d /c ""' + l.versionsDir + '\\%AGENV_VERSION%\\' + l.executable + '" ' + ownerFlag(name) + '"',
      "",
    ].join("\r\n")
  }
  return [
    "#!/bin/sh",
    'v=$(cat "' + l.pointer + '") || exit 9',
    '[ -x "' + l.versionsDir + '/$v/' + l.executable + '" ] || exit 9',
    'exec /bin/sh "' + l.versionsDir + '/$v/' + l.executable + '" ' + ownerFlag(name),
    "",
  ].join("\n")
}

const xmlEscape = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c])

// A hidden, current-user logon task in the XML schtasks /Create /XML reads. user (DOMAIN\name) binds
// the trigger and principal to the person registering it, so no administrator right is needed.
// restart adds the failure-restart policy ({ count, interval }); without it the task runs once.
export function logonTaskXml({ name, user, description, command, args, restart, runOnBattery = true, executionTimeLimit = "PT0S" }) {
  assertOwned(name)
  const who = user ? "<UserId>" + xmlEscape(user) + "</UserId>" : ""
  const settings = [
    restart ? "<RestartOnFailure><Interval>" + xmlEscape(restart.interval) + "</Interval><Count>" + Number(restart.count) + "</Count></RestartOnFailure>" : "",
    "<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "<DisallowStartIfOnBatteries>" + !runOnBattery + "</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>" + !runOnBattery + "</StopIfGoingOnBatteries>",
    restart ? "<StartWhenAvailable>true</StartWhenAvailable>" : "",
    "<ExecutionTimeLimit>" + xmlEscape(executionTimeLimit) + "</ExecutionTimeLimit><Hidden>true</Hidden><Enabled>true</Enabled>",
  ].join("")
  const text = [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo><Description>" + xmlEscape(description ?? name + ", registered by agenv") + "</Description></RegistrationInfo>",
    "  <Triggers><LogonTrigger><Enabled>true</Enabled>" + who + "</LogonTrigger></Triggers>",
    '  <Principals><Principal id="Author">' + who + "<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>",
    "  <Settings>" + settings + "</Settings>",
    '  <Actions Context="Author"><Exec><Command>' + xmlEscape(command) + "</Command><Arguments>" + xmlEscape(args) + "</Arguments></Exec></Actions>",
    "</Task>",
    "",
  ].join("\r\n")
  return { kind: "task-xml", text, bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]) }
}

export function definition(platform, { name, shim, user }) {
  assertOwned(name)
  if (platform === "win32") return logonTaskXml({ name, user, command: "%SystemRoot%\\System32\\conhost.exe", args: '--headless %SystemRoot%\\System32\\cmd.exe /d /c "' + shim + '"' })
  if (platform === "linux") {
    const text = ["[Unit]", "Description=" + name + ", registered by agenv", "", "[Service]", "Type=simple", "ExecStart=/bin/sh " + shim, "Restart=no", "", "[Install]", "WantedBy=default.target", ""].join("\n")
    return { kind: "systemd-unit", text, bytes: Buffer.from(text) }
  }
  if (platform === "darwin") {
    const text = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key><string>" + xmlEscape(name) + "</string>",
      "  <key>ProgramArguments</key><array><string>/bin/sh</string><string>" + xmlEscape(shim) + "</string></array>",
      "  <key>RunAtLoad</key><true/>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n")
    return { kind: "launchd-plist", text, bytes: Buffer.from(text) }
  }
  throw new Error("no startup definition for " + platform)
}

// Registration, start, stop, query and removal through each platform's own service manager, so
// the manager parses the generated definition (schtasks /XML, systemd-analyze verify).
export function commands(platform, { name, file }) {
  assertOwned(name)
  if (platform === "win32") {
    const schtasks = "C:\\Windows\\System32\\schtasks.exe"
    return {
      register: [schtasks, "/Create", "/TN", name, "/XML", file, "/F"],
      start: [schtasks, "/Run", "/TN", name],
      stop: [schtasks, "/End", "/TN", name],
      query: [schtasks, "/Query", "/TN", name, "/XML"],
      unregister: [schtasks, "/Delete", "/TN", name, "/F"],
    }
  }
  if (platform === "linux") {
    const unit = "\"$HOME/.config/systemd/user/" + name + ".service\""
    return {
      register: ["/bin/sh", "-c", "mkdir -p \"$HOME/.config/systemd/user\" && cp '" + file + "' " + unit + " && systemd-analyze --user verify " + unit + " && systemctl --user daemon-reload && systemctl --user enable " + name + ".service"],
      start: ["systemctl", "--user", "start", name + ".service"],
      stop: ["systemctl", "--user", "stop", name + ".service"],
      query: ["systemctl", "--user", "cat", name + ".service"],
      unregister: ["/bin/sh", "-c", "systemctl --user disable " + name + ".service; rm -f " + unit + " && systemctl --user daemon-reload"],
    }
  }
  throw new Error("no service manager commands for " + platform)
}

export function processListCommand(platform) {
  if (platform === "win32") {
    const ps = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; args = [string]$_.CommandLine } } | ConvertTo-Json -Compress"
    return ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")]
  }
  return ["/bin/ps", "-eo", "pid=,ppid=,args="]
}

export function parseProcessList(platform, stdout) {
  if (platform === "win32") return [].concat(JSON.parse(stdout || "[]"))
  return String(stdout).trim().split("\n").filter(Boolean).map((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    return { pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }
  })
}

// Owned: a process whose command line carries the entry's owner flag, and everything below it.
// External: any other process running something from the owned versions directory.
export function ownedProcesses(procs, { name, versionsDir }) {
  const has = (args, needle) => String(args ?? "").toLowerCase().includes(needle.toLowerCase())
  const owned = new Set(procs.filter((p) => has(p.args, ownerFlag(name))).map((p) => p.pid))
  let grew = true
  while (grew) {
    grew = false
    for (const p of procs) if (!owned.has(p.pid) && owned.has(p.ppid)) { owned.add(p.pid); grew = true }
  }
  const external = procs.filter((p) => !owned.has(p.pid) && has(p.args, versionsDir)).map((p) => p.pid)
  return { owned: [...owned], external }
}

export function killCommand(platform, pids) {
  if (platform === "win32") return ["C:\\Windows\\System32\\taskkill.exe", "/F", "/T", ...pids.flatMap((p) => ["/PID", String(p)])]
  return ["/bin/kill", "-9", ...pids.map(String)]
}

export function classifyStop({ ownedAfter, external }) {
  if (ownedAfter.length) return { status: "failed", reason: "owned processes outlived the stop", ownedAfter }
  if (external.length) return { status: "conflict", reason: "another session runs this program; it was left running", external }
  return { status: "satisfied" }
}

const versionKey = (v) => v.split(".").map((n) => Number(n) || 0)
const newer = (a, b) => {
  const x = versionKey(a)
  const y = versionKey(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0)
  return 0
}

export function reconcileVersion({ current, versions }) {
  if (versions.some((v) => v.version === current && v.executable)) return { status: "satisfied", current }
  const usable = versions.filter((v) => v.executable).sort((a, b) => newer(b.version, a.version))
  if (!usable.length) return { status: "failed", reason: "no installed version has its executable", current }
  return { status: "changed", current: usable[0].version, repointedFrom: current }
}
