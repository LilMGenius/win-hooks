// Second rung: the VirtualBox base package (GPLv3, never the Extension Pack) under the Windows Hypervisor Platform.
// Every operation reports itself unsupported until a host needs this rung; selecting it is a
// probe result, and implementing it replaces these bodies without touching any caller.
export const backend = "virtualbox"

function unsupported(op) {
  return Promise.reject(Object.assign(new Error("virtualbox" + " backend: " + op + " is not implemented on this host's rung"), { status: "unsupported" }))
}

export const provision = () => unsupported("provision")
export const snapshot = () => unsupported("snapshot")
export const restore = () => unsupported("restore")
export const run = () => unsupported("run")
export const collect = () => unsupported("collect")
export const discard = () => unsupported("discard")
