// Start a command and send it the interrupt a person's Ctrl+C sends. POSIX: a plain child and
// SIGINT. Windows has no signal one process can send another; Ctrl+C is a console event, so the
// child starts in a console of its own (Start-Process, hidden) and a helper joins that console and
// raises CTRL_C_EVENT there (GenerateConsoleCtrlEvent), which Node delivers to the child as SIGINT.
// A process that ignores Ctrl+C hands that state to every child, and one holding it never sees
// CTRL_C_EVENT, so the starter clears it before starting the child, which then begins as a command
// a person starts from a terminal does (measured 2026-11-22: the bash an agent's shell tool starts
// carries the state, and the load under it ran all 800 files to exit 0 after the event was raised).
import { spawn, spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const PS = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
const enc = (script) => Buffer.from(script, "utf16le").toString("base64")
const q = (s) => "'" + String(s).replaceAll("'", "''") + "'"

const CTRL_TYPE = [
  "$s = @'",
  "using System; using System.Runtime.InteropServices;",
  "public static class Ctrl {",
  "  [DllImport(\"kernel32.dll\")] public static extern bool FreeConsole();",
  "  [DllImport(\"kernel32.dll\")] public static extern bool AttachConsole(uint id);",
  "  [DllImport(\"kernel32.dll\")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);",
  "  [DllImport(\"kernel32.dll\")] public static extern bool GenerateConsoleCtrlEvent(uint e, uint g);",
  "}",
  "'@",
  "Add-Type -TypeDefinition $s",
].join("\n")

export function startInterruptible(exe, args, env) {
  if (process.platform !== "win32") {
    const child = spawn(exe, args, { env, stdio: "ignore" })
    return { pid: Promise.resolve(child.pid), exited: new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal }))) }
  }
  const argList = args.map((a) => '"' + String(a).replaceAll('"', '\\"') + '"').join(" ")
  const script = [
    CTRL_TYPE,
    "[Ctrl]::SetConsoleCtrlHandler([IntPtr]::Zero, $false) | Out-Null",
    "$p = Start-Process -FilePath " + q(exe) + " -ArgumentList " + q(argList) + " -WindowStyle Hidden -PassThru; [Console]::Out.WriteLine('pid ' + $p.Id); [Console]::Out.Flush(); $p.WaitForExit(); [Console]::Out.WriteLine('exit ' + $p.ExitCode)",
  ].join("\n")
  // The starter runs as long as the load, under the test's disposable home, where Windows PowerShell
  // can write its module cache relative to its working folder; that folder is a temp one of its own.
  const cwd = path.join(os.tmpdir(), "agenv-powershell")
  mkdirSync(cwd, { recursive: true })
  const starter = spawn(PS, ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc(script)], { env, cwd, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] })
  let text = ""
  let gotPid
  const pid = new Promise((resolve) => { gotPid = resolve })
  const exited = new Promise((resolve) => {
    starter.stdout.on("data", (c) => {
      text += c
      const p = text.match(/pid (\d+)/)
      if (p) gotPid(Number(p[1]))
      const e = text.match(/exit (-?\d+)/)
      if (e) resolve({ code: Number(e[1]), signal: null })
    })
    starter.on("exit", () => resolve({ code: Number(text.match(/exit (-?\d+)/)?.[1] ?? NaN), signal: null }))
  })
  return { pid, exited }
}

const CTRL_C = [
  CTRL_TYPE,
  "[Ctrl]::FreeConsole() | Out-Null",
  "if (-not [Ctrl]::AttachConsole([uint32]$args[0])) { exit 3 }",
  "[Ctrl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null",
  "if (-not [Ctrl]::GenerateConsoleCtrlEvent(0, 0)) { exit 4 }",
  "Start-Sleep -Milliseconds 300",
  "exit 0",
].join("\n")

export function interrupt(pid) {
  if (process.platform !== "win32") { process.kill(pid, "SIGINT"); return 0 }
  return spawnSync(PS, ["-NoProfile", "-NonInteractive", "-EncodedCommand", enc("& { " + CTRL_C + " } " + pid)], { windowsHide: true, stdio: "ignore", timeout: 60_000 }).status
}
