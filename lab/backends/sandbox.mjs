// Windows Sandbox as the quick disposable runner beside the Hyper-V rung. Measured 2026-11-03 on
// Windows 11 Pro 26200: the feature and WindowsSandbox.exe are present but the wsb command-line
// client is not, and WindowsSandbox.exe always opens a visible window on the operator's desktop,
// so it cannot run unattended and hidden. The probe still reports it; runs use Hyper-V guests until
// a host has wsb, which replaces these bodies.
export const backend = "sandbox"

function unsupported(op) {
  return Promise.reject(Object.assign(new Error("sandbox backend: " + op + " needs the wsb client, absent on this host"), { status: "unsupported" }))
}

export const provision = () => unsupported("provision")
export const snapshot = () => unsupported("snapshot")
export const restore = () => unsupported("restore")
export const run = () => unsupported("run")
export const collect = () => unsupported("collect")
export const discard = () => unsupported("discard")
