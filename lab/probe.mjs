// Host capability probe. Reads what the host reports today; the selection it feeds is recorded in
// every receipt so an old receipt stays readable after the host edition changes.
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"

function ps(command) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, encoding: "utf8", timeout: 60_000 })
}

function onPath(exe) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter)
  const names = process.platform === "win32" ? [exe + ".exe", exe + ".cmd", exe] : [exe]
  return dirs.some((d) => names.some((n) => d && existsSync(path.join(d, n))))
}

export function probeHost() {
  const facts = { platform: process.platform, arch: process.arch, probedAt: new Date().toISOString() }
  if (process.platform === "win32") {
    const raw = ps([
      "$cv = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'",
      "$f = @{}; Get-CimInstance Win32_OptionalFeature -Filter \"Name='Microsoft-Hyper-V-All' or Name='Containers-DisposableClientVM' or Name='HypervisorPlatform' or Name='VirtualMachinePlatform'\" | ForEach-Object { $f[$_.Name] = [int]$_.InstallState }",
      "$svc = Get-Service vmms -ErrorAction SilentlyContinue",
      "[ordered]@{ edition = $cv.EditionID; build = \"$($cv.CurrentBuild).$($cv.UBR)\"; displayVersion = $cv.DisplayVersion; features = $f; vmms = if ($svc) { \"$($svc.Status)\".ToLower() } else { 'absent' }; hyperVModule = [bool](Get-Module -ListAvailable Hyper-V); sandboxExe = Test-Path \"$env:windir\\System32\\WindowsSandbox.exe\"; vbox = Test-Path \"$env:ProgramFiles\\Oracle\\VirtualBox\\VBoxManage.exe\" } | ConvertTo-Json -Compress -Depth 4",
    ].join("; "))
    const r = JSON.parse(raw)
    const state = (n) => (r.features?.[n] === 1 ? "enabled" : r.features?.[n] === 2 ? "disabled" : "absent")
    Object.assign(facts, {
      edition: r.edition,
      build: r.build,
      displayVersion: r.displayVersion,
      hyperV: { feature: state("Microsoft-Hyper-V-All"), service: r.vmms, module: r.hyperVModule },
      sandbox: { feature: state("Containers-DisposableClientVM"), exe: r.sandboxExe },
      virtualMachinePlatform: state("VirtualMachinePlatform"),
      whp: state("HypervisorPlatform"),
      virtualbox: { installed: r.vbox },
      qemu: { installed: onPath("qemu-system-x86_64") },
    })
  } else {
    Object.assign(facts, { kvm: existsSync("/dev/kvm"), qemu: { installed: onPath("qemu-system-x86_64") }, virtualbox: { installed: onPath("VBoxManage") } })
  }
  return facts
}
