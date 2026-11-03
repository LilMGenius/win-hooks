// Every call carries the launch secret as a bearer token; the browser adds the page's Origin to
// each POST, which the server requires. The secret lives in this module only, never in storage.
let token = null

export function takeToken() {
  const m = location.hash.match(/^#token=([A-Za-z0-9_-]{43})$/)
  token = m ? m[1] : null
  history.replaceState(null, "", location.pathname)
  return token !== null
}

export class ApiError extends Error {
  constructor(kind, message, body = null) { super(message); this.kind = kind; this.body = body }
}

async function call(path, init = {}) {
  let res
  try {
    res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), Authorization: "Bearer " + token }, cache: "no-store" })
  } catch {
    throw new ApiError("offline", "agenv ui is no longer running. Start it again with agenv ui.")
  }
  const body = await res.json().catch(() => null)
  if (res.status === 401) throw new ApiError("session", "This window's session has ended. Start it again with agenv ui.")
  if (res.status === 409) throw new ApiError("stale", "What you reviewed is out of date, so nothing was changed. The current preview is below; review it before you try again.", body)
  if (res.status >= 500) throw new ApiError("server", "agenv hit an error it could not handle. Details are in the agenv ui server log.")
  if (!res.ok && res.status !== 422) throw new ApiError("refused", body?.error ?? "The request was refused (" + res.status + ").")
  return body
}

export const read = (path) => call(path)
export const apply = (path, digest) => call(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ digest }) })
