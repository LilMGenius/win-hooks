// Last rung: unaccelerated QEMU emulation for Linux guests when no hypervisor rung is available.
// Every operation reports itself unsupported until a host needs this rung; selecting it is a
// probe result, and implementing it replaces these bodies without touching any caller.
export const backend = "emulation"

function unsupported(op) {
  return Promise.reject(Object.assign(new Error("emulation" + " backend: " + op + " is not implemented on this host's rung"), { status: "unsupported" }))
}

export const provision = () => unsupported("provision")
export const snapshot = () => unsupported("snapshot")
export const restore = () => unsupported("restore")
export const run = () => unsupported("run")
export const collect = () => unsupported("collect")
export const discard = () => unsupported("discard")
