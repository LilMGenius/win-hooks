import { useEffect, useRef, useState } from "preact/hooks"
import { ApiError, apply, read } from "./api.js"

const SCREENS = [
  { id: "machine", label: "This machine" },
  { id: "recommended", label: "Recommended" },
  { id: "save", label: "Save" },
  { id: "load", label: "Load" },
  { id: "profiles", label: "Profiles" },
  { id: "contributions", label: "Contributions" },
  { id: "history", label: "History" },
]

function useRead(path) {
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const reload = () => {
    setState((s) => ({ ...s, loading: true, error: null }))
    read(path).then((data) => setState({ loading: false, data, error: null }), (error) => setState({ loading: false, data: null, error }))
  }
  useEffect(reload, [path])
  return { ...state, reload, replace: (data) => setState({ loading: false, data, error: null }) }
}

export function NoSession() {
  return (
    <main class="lone">
      <h1>agenv</h1>
      <p>This window has no session. Run <code>agenv ui</code> to open a new one.</p>
    </main>
  )
}

export function App() {
  const [screen, setScreen] = useState("machine")
  const status = useRead("/api/status")
  const heading = useRef(null)
  const go = (id) => { setScreen(id); requestAnimationFrame(() => heading.current?.focus()) }
  const session = status.data?.session
  const fatal = status.error && ["session", "offline"].includes(status.error.kind) ? status.error : null
  if (fatal) return <main class="lone"><h1>agenv</h1><p role="alert">{fatal.message}</p></main>
  const label = SCREENS.find((s) => s.id === screen).label
  return (
    <div class="shell">
      <a class="skip" href="#main">Skip to content</a>
      <header class="top">
        <span class="brand">agenv</span>
        <dl class="facts" aria-label="Session">
          <div><dt>Profile</dt><dd class="mono">{session ? session.dataRoot ?? "none chosen" : "…"}</dd></div>
          <div><dt>Secrets</dt><dd>{session ? (session.includeSecrets ? "included in save and load" : "not included") : "…"}</dd></div>
        </dl>
      </header>
      <nav class="nav" aria-label="Screens">
        <ul>
          {SCREENS.map((s) => (
            <li key={s.id}><button type="button" aria-current={s.id === screen ? "page" : undefined} onClick={() => go(s.id)}>{s.label}</button></li>
          ))}
        </ul>
      </nav>
      <main id="main" class="main">
        <h1 tabIndex={-1} ref={heading}>{label}</h1>
        {screen === "machine" && <Machine status={status} />}
        {screen === "recommended" && <Recommended />}
        {screen === "save" && <Save session={session} />}
        {screen === "load" && <Load session={session} />}
        {screen === "profiles" && <Profiles />}
        {screen === "contributions" && <Contributions />}
        {screen === "history" && <History />}
      </main>
    </div>
  )
}

function Loading({ state, children }) {
  if (state.loading && !state.data) return <p class="muted" role="status">Reading this machine…</p>
  if (state.error) return <p class="note bad" role="alert">{state.error.message}</p>
  return children
}

function Refresh({ state, what }) {
  return <button type="button" class="quiet" onClick={state.reload} disabled={state.loading}>{state.loading ? "Refreshing…" : "Refresh " + what}</button>
}

function Unavailable({ data }) {
  return (
    <div class="note warn" role="status">
      <p>{data.error}</p>
      <p>Start <code>agenv ui --data-root &lt;profile folder&gt;</code> to work with a profile.</p>
    </div>
  )
}

function toolState(t) {
  if (!t.installed) return { text: "Not installed", tone: "bad" }
  if (t.executable === true) return { text: "Runs", tone: "ok" }
  if (t.executable === false) return { text: "Installed, does not run", tone: "bad" }
  return { text: "Installed, not checked", tone: "warn" }
}

function problemLines(d) {
  const tools = new Set((d.inventory?.tools ?? []).map((t) => t.id))
  return (d.lines ?? []).filter((l) => !tools.has(l.split(":")[0]))
}

function Machine({ status }) {
  const d = status.data
  const problems = d && d.status === "failed" ? problemLines(d) : []
  return (
    <Loading state={status}>
      {d && (
        <>
          <div class="bar"><p class="lede">{d.status === "satisfied" ? "Nothing here needs your attention." : d.status === "unavailable" ? d.error : "Some things need attention."}</p><Refresh state={status} what="status" /></div>
          {problems.length > 0 && <section aria-labelledby="problems"><h2 id="problems">Needs attention</h2><ul class="list">{problems.map((l) => <li key={l}>{l}</li>)}</ul></section>}
          <section aria-labelledby="tools">
            <h2 id="tools">Tools</h2>
            {d.inventory?.tools?.length ? (
              <div class="scroll"><table>
                <thead><tr><th scope="col">Tool</th><th scope="col">State</th><th scope="col">Version</th><th scope="col">Location</th></tr></thead>
                <tbody>{d.inventory.tools.map((t) => { const s = toolState(t); return (
                  <tr key={t.id}><th scope="row">{t.id}</th><td><span class={"chip " + s.tone}>{s.text}</span></td><td class="mono">{t.route?.version ?? "—"}</td><td class="mono path">{t.route?.realPath ?? "—"}</td></tr>
                ) })}</tbody>
              </table></div>
            ) : <p class="muted">No tools are named yet. Choose a profile to see the tools it uses.</p>}
          </section>
          <section aria-labelledby="signing">
            <h2 id="signing">Commit signing</h2>
            <p>{d.signing?.status === "satisfied" ? "Commits can be signed now." : d.signing?.status === "unavailable" ? "Signing is required but cannot sign: " + d.signing.reason : d.signing?.reason ? "Not checked: " + d.signing.reason : "Signing is not required."}</p>
          </section>
          {d.pending?.length > 0 && <section aria-labelledby="pending"><h2 id="pending">Saves waiting for approval</h2><ul class="list mono">{d.pending.map((p) => <li key={p}>{p}</li>)}</ul></section>}
        </>
      )}
    </Loading>
  )
}

const sentence = (s) => (s ? s[0].toUpperCase() + s.slice(1) + "." : "")

function Recommended() {
  const r = useRead("/api/recommendations")
  const list = r.data?.recommendations ?? []
  return (
    <Loading state={r}>
      {r.data && (
        <>
          <div class="bar"><p class="lede">{list.length ? "agenv found " + list.length + " missing " + (list.length === 1 ? "program" : "programs") + " it relies on." : "Everything agenv relies on is installed."}</p><Refresh state={r} what="recommendations" /></div>
          {list.length > 0 && (
            <ul class="cards">{list.map((x) => (
              <li key={x.id}><h2 class="mono">{x.id}</h2><p>{sentence(x.reason)}</p><p class="muted">Add it to a profile and load it, or install it with your usual installer.</p></li>
            ))}</ul>
          )}
        </>
      )}
    </Loading>
  )
}

function Consent({ count, noun, verb, doing, where, digest, path, body = {}, label, onDone, onStale }) {
  const [step, setStep] = useState("idle")
  const [error, setError] = useState(null)
  const confirmRef = useRef(null)
  const openRef = useRef(null)
  useEffect(() => { if (step === "confirm") confirmRef.current?.focus() }, [step])
  const cancel = () => { setStep("idle"); requestAnimationFrame(() => openRef.current?.focus()) }
  const run = async () => {
    setStep("busy"); setError(null)
    try { onDone(await apply(path, { ...body, digest })); setStep("idle") }
    catch (e) {
      setStep("idle")
      if (e instanceof ApiError && e.kind === "stale" && e.body) onStale(e.body)
      setError(e)
    }
  }
  const things = count + " " + noun + (count === 1 ? "" : "s")
  const action = label ?? verb + " " + things
  return (
    <div class="consent">
      {step === "idle" && <button type="button" ref={openRef} class="primary" onClick={() => setStep("confirm")}>{action}…</button>}
      {step !== "idle" && (
        <div class="confirm" role="group" aria-labelledby="confirm-title">
          <p id="confirm-title" tabIndex={-1} ref={confirmRef}><strong>{action} {where}?</strong></p>
          <p class="muted">This applies the preview shown here (<span class="mono">{digest.slice(0, 12)}</span>). If anything changed since, agenv changes nothing and shows the new preview.</p>
          <div class="row">
            <button type="button" class="primary" onClick={run} disabled={step === "busy"} aria-busy={step === "busy" ? "true" : undefined}>{step === "busy" ? doing + "…" : "Yes, " + verb.toLowerCase()}</button>
            <button type="button" class="quiet" onClick={cancel} disabled={step === "busy"}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p class="note bad" role="alert">{error.message}</p>}
    </div>
  )
}

function Outcome({ result }) {
  if (!result) return null
  const ok = result.status === "changed" || result.status === "satisfied"
  const lines = result.results ? result.results.map((r) => sentence(r.summary ?? r.status)) : result.written ? result.written.map((w) => "Wrote " + w) : result.lines ?? []
  return (
    <div class={"note " + (ok ? "good" : "bad")} role="status">
      <p><strong>{ok ? "Done." : "Not everything finished."}</strong></p>
      <ul class="list">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
    </div>
  )
}

const changeKind = (c) => (c.after === null ? "Remove" : c.before === null ? "Add" : "Update")

function Save({ session }) {
  const p = useRead("/api/save/preview")
  const [result, setResult] = useState(null)
  const d = p.data
  const pv = d?.preview
  const issues = pv ? [...pv.authRequirements.map((a) => ["Sign in on the other machine", a.repo, "not saved"]), ...pv.conflicts.map((c) => ["Conflict", c.repo, c.reason]), ...pv.refused.map((r) => ["Refused", r.repo, r.reason]), ...pv.failures.map((f) => ["Failed", f.repo, f.reason])] : []
  return (
    <Loading state={p}>
      {d && d.status === "unavailable" && <Unavailable data={d} />}
      {pv && (
        <>
          <div class="bar"><p class="lede">{d.status === "satisfied" ? "Nothing to save: the profile already matches this machine." : d.status === "needs-consent" ? "Saving would make these changes to the profile." : "This save cannot run until the problems below are resolved."}</p><Refresh state={p} what="preview" /></div>
          {pv.changes.length > 0 && (
            <section aria-labelledby="changes"><h2 id="changes">Files</h2><div class="scroll"><table>
              <thead><tr><th scope="col">Change</th><th scope="col">Path in the profile</th></tr></thead>
              <tbody>{pv.changes.map((c) => <tr key={c.path}><td><span class={"chip " + (changeKind(c) === "Remove" ? "bad" : "neutral")}>{changeKind(c)}</span></td><td class="mono path">{c.path}</td></tr>)}</tbody>
            </table></div></section>
          )}
          {pv.listChanges.length > 0 && <section aria-labelledby="lists"><h2 id="lists">Lists</h2><ul class="list">{pv.listChanges.map((l) => <li key={l.key}><span class="mono">{l.key}</span>: {l.added.length} added, {l.removed.length} removed</li>)}</ul></section>}
          {issues.length > 0 && <section aria-labelledby="issues"><h2 id="issues">Not saved</h2><ul class="list">{issues.map(([k, what, why]) => <li key={k + what}><strong>{k}</strong> <span class="mono">{what}</span>: {why}</li>)}</ul></section>}
          {d.status === "needs-consent" && <Consent count={pv.changes.length + pv.listChanges.length} noun="change" verb="Save" doing="Saving" where={<>to <span class="mono">{session?.dataRoot ?? "the profile"}</span></>} digest={pv.digest} path="/api/save/apply" onDone={(r) => { setResult(r); p.reload() }} onStale={(body) => p.replace(body)} />}
        </>
      )}
      <Outcome result={result} />
    </Loading>
  )
}

function Load({ session }) {
  const p = useRead("/api/load/plan")
  const [result, setResult] = useState(null)
  const d = p.data
  const actions = d?.plan?.actions ?? []
  return (
    <Loading state={p}>
      {d && d.status === "unavailable" && <Unavailable data={d} />}
      {d?.plan && (
        <>
          <div class="bar"><p class="lede">{d.status === "satisfied" ? "Nothing to load: this machine already matches the profile." : "Loading would make these changes on this machine."}</p><Refresh state={p} what="plan" /></div>
          {actions.length > 0 && (
            <section aria-labelledby="steps"><h2 id="steps">Steps</h2><div class="scroll"><table>
              <thead><tr><th scope="col">Step</th><th scope="col">What</th><th scope="col">Needs</th></tr></thead>
              <tbody>{actions.map((a) => (
                <tr key={a.actionId}><td>{a.operation}</td><td class="mono path">{a.target}</td><td>{a.blocked ? <span class="chip bad">Blocked: {a.blocked.reason}</span> : a.requires === "none" ? "—" : a.requires}</td></tr>
              ))}</tbody>
            </table></div></section>
          )}
          {d.status === "needs-consent" && <Consent count={actions.length} noun="step" verb="Load" doing="Loading" where={<>from <span class="mono">{session?.dataRoot ?? "the profile"}</span> onto this machine</>} digest={d.plan.digest} path="/api/load/apply" onDone={(r) => { setResult(r); p.reload() }} onStale={(body) => p.replace(body)} />}
        </>
      )}
      <Outcome result={result} />
    </Loading>
  )
}

// Run ids are <command>-<plan digest prefix>-<epoch ms>; the person reads the command and the plan.
const runKind = (id) => { const [cmd, plan] = String(id).split("-"); return (cmd ? cmd[0].toUpperCase() + cmd.slice(1) : "Run") + (plan ? " (plan " + plan.slice(0, 8) + ")" : "") }
const when = (iso) => { const t = new Date(iso); return isNaN(t) ? "—" : t.toLocaleString() }

function History() {
  const h = useRead("/api/journal")
  const runs = h.data?.runs ?? []
  return (
    <Loading state={h}>
      {h.data && (
        <>
          <div class="bar"><p class="lede">{runs.length ? "Every change agenv made on this machine, newest first." : "agenv has not changed anything on this machine yet."}</p><Refresh state={h} what="history" /></div>
          {runs.length > 0 && (
            <div class="scroll"><table>
              <thead><tr><th scope="col">Started</th><th scope="col">What ran</th><th scope="col">Files written</th><th scope="col">Finished</th><th scope="col">Rolled back</th></tr></thead>
              <tbody>{runs.map((r) => <tr key={r.runId}><td>{when(r.startedAt)}</td><td title={r.runId}>{runKind(r.runId)}</td><td>{r.writes}</td><td>{r.completed}</td><td>{r.rolledBack}{r.conflicts ? " (" + r.conflicts + " kept)" : ""}</td></tr>)}</tbody>
            </table></div>
          )}
        </>
      )}
    </Loading>
  )
}

const shortDigest = (d) => (d ? String(d).slice(0, 12) : "—")
const SUPPORT = { verified: "ok", experimental: "warn", unverified: "warn", unsupported: "bad", "not-applicable": "neutral" }

function Profiles() {
  const c = useRead("/api/catalog")
  const entries = c.data?.entries ?? []
  return (
    <Loading state={c}>
      {c.data?.status === "failed" && <div class="note bad" role="alert"><p><strong>The catalog did not pass its checks, so no profile is shown.</strong></p><ul class="list">{(c.data.lines ?? []).map((l) => <li key={l}>{l}</li>)}</ul></div>}
      {c.data?.status === "satisfied" && (
        <>
          <div class="bar"><p class="lede">{entries.length ? "Creator profiles you can adopt. Each lists exactly what it installs and asks for." : "The catalog is empty."}</p><Refresh state={c} what="catalog" /></div>
          {entries.map((e) => <Profile key={e.id} entry={e} onChanged={c.reload} />)}
        </>
      )}
    </Loading>
  )
}

function Profile({ entry: e, onChanged }) {
  const [open, setOpen] = useState(null)
  const adopted = Boolean(e.adoption)
  const status = !adopted ? "Not adopted" : !e.adoption.following ? "Adopted, not following" : e.follow?.status === "update-available" ? "Update available" : e.follow?.status === "unreadable" ? "Revision unreadable" : "Following, up to date"
  const tone = !adopted ? "neutral" : e.follow?.status === "update-available" ? "warn" : e.follow?.status === "unreadable" ? "bad" : "ok"
  return (
    <section class="profile" aria-labelledby={"p-" + e.id}>
      <div class="bar">
        <h2 id={"p-" + e.id} class="mono">{e.id}</h2>
        <span class={"chip " + tone}>{status}</span>
      </div>
      <p>{e.intendedWorkflow}</p>
      <dl class="meta">
        <div><dt>Creator</dt><dd>{e.creator} ({e.label === "creator" ? "by the creator" : "inspired by the creator"}, {e.authorshipKind})</dd></div>
        <div><dt>License</dt><dd>{e.license}</dd></div>
        <div><dt>Platforms</dt><dd>{e.platforms.join(", ")}{e.runsHere ? "" : " (not this machine)"}</dd></div>
        <div><dt>Asks for</dt><dd>{e.permissions.length ? e.permissions.join(", ") : "nothing"}</dd></div>
        <div><dt>Revision</dt><dd class="mono">{shortDigest(e.revision?.digest)}</dd></div>
        {adopted && <div><dt>Follow policy</dt><dd>{e.adoption.policy === "compatible-auto" ? "apply compatible updates on their own" : "review every update"}</dd></div>}
      </dl>
      {e.tools.length > 0 && (
        <div class="scroll"><table>
          <caption class="sr">Tools in {e.id}</caption>
          <thead><tr><th scope="col">Tool</th><th scope="col">Version</th><th scope="col">Support here</th></tr></thead>
          <tbody>{e.tools.map((t) => <tr key={t.id}><th scope="row" class="mono">{t.id}</th><td class="mono">{t.version}</td><td><span class={"chip " + (SUPPORT[t.support] ?? "neutral")}>{t.support}</span></td></tr>)}</tbody>
        </table></div>
      )}
      <div class="row">
        {!adopted && e.runsHere && <button type="button" class="quiet" aria-expanded={open === "adopt"} onClick={() => setOpen(open === "adopt" ? null : "adopt")}>Review adopting {e.id}</button>}
        {adopted && <FollowControls entry={e} onChanged={onChanged} />}
      </div>
      {open === "adopt" && !adopted && <Adopt id={e.id} onDone={onChanged} />}
    </section>
  )
}

function PlanSteps({ plan, permissions, preserved }) {
  return (
    <>
      {plan.actions.length > 0 ? <ul class="list">{plan.actions.map((a, i) => <li key={i}>{a}</li>)}</ul> : <p class="muted">No change on this machine; adopting records the revision you approve.</p>}
      <p>Asks for: {permissions?.length ? permissions.join(", ") : "nothing"}</p>
      {preserved?.length > 0 && <p>Kept as yours: <span class="mono">{preserved.map((x) => x.resourceKey).join(", ")}</span></p>}
    </>
  )
}

function Adopt({ id, onDone }) {
  const p = useRead("/api/adopt/plan?profile=" + id)
  const [result, setResult] = useState(null)
  const d = p.data
  return (
    <div class="sub">
      <Loading state={p}>
        {d?.status === "unavailable" && <Unavailable data={d} />}
        {d?.plan && (
          <>
            <h3>Adopting {id}</h3>
            <PlanSteps plan={d.plan} permissions={d.permissions} preserved={d.preserved} />
            {d.status === "needs-consent" && <Consent count={d.plan.actions.length} noun="step" label={d.plan.actions.length ? undefined : "Adopt " + id} verb="Adopt" doing="Adopting" where={d.plan.actions.length ? <>from <span class="mono">{id}</span> onto this machine</> : <>and record the revision you reviewed</>} digest={d.plan.digest} path="/api/adopt/apply" body={{ profile: id }} onDone={(r) => { setResult(r); onDone() }} onStale={(body) => p.replace(body)} />}
          </>
        )}
        <Outcome result={result} />
      </Loading>
    </div>
  )
}

function FollowControls({ entry: e, onChanged }) {
  const [busy, setBusy] = useState(false)
  const [check, setCheck] = useState(null)
  const [error, setError] = useState(null)
  const post = async (path, body, keep) => {
    setBusy(true); setError(null)
    try { const r = await apply(path, body); if (keep) setCheck(r); else onChanged() } catch (x) { setError(x) } finally { setBusy(false) }
  }
  const nextPolicy = e.adoption.policy === "compatible-auto" ? "review" : "compatible-auto"
  return (
    <div class="follow">
      <div class="row">
        {e.adoption.following && <button type="button" class="quiet" disabled={busy} onClick={() => post("/api/follow/check", { profile: e.id }, true)}>Check {e.id} for an update</button>}
        {e.adoption.following && <button type="button" class="quiet" disabled={busy} onClick={() => post("/api/follow/settings", { profile: e.id, policy: nextPolicy })}>{nextPolicy === "review" ? "Review every update" : "Apply compatible updates on their own"}</button>}
        {e.adoption.following && <button type="button" class="quiet" disabled={busy} onClick={() => post("/api/follow/settings", { profile: e.id, stop: true })}>Stop following {e.id}</button>}
      </div>
      {error && <p class="note bad" role="alert">{error.message}</p>}
      {check && <FollowResult id={e.id} result={check} onDone={() => { setCheck(null); onChanged() }} />}
    </div>
  )
}

function FollowResult({ id, result, onDone }) {
  const [current, setCurrent] = useState(result)
  const [done, setDone] = useState(null)
  const f = current.follow
  if (!f) return <Outcome result={current} />
  if (f.status !== "update-available") return <p class="note good" role="status">{(current.lines ?? []).join(" ")}</p>
  const d = f.diff
  return (
    <div class="sub">
      <h3>A newer revision of {id}</h3>
      <p>{sentence(f.reason)}</p>
      <ul class="list">
        {d.tools.added.map((t) => <li key={"a" + t}>Adds <span class="mono">{t}</span></li>)}
        {d.tools.removed.map((t) => <li key={"r" + t}>Drops <span class="mono">{t}</span></li>)}
        {d.tools.changed.map((t) => <li key={"c" + t.id}><span class="mono">{t.id}</span> {t.from} to {t.to}</li>)}
        {d.permissions.added.map((x) => <li key={"p" + x}>Asks for <strong>{x}</strong></li>)}
      </ul>
      {current.status === "needs-consent" && current.plan && <Consent count={current.plan.actions.length} noun="step" label={current.plan.actions.length ? undefined : "Update " + id} verb="Update" doing="Updating" where={<>to the revision shown here</>} digest={current.plan.digest} path="/api/follow/apply" body={{ profile: id }} onDone={(r) => { setDone(r); onDone() }} onStale={(body) => setCurrent(body)} />}
      {current.status !== "needs-consent" && <Outcome result={current} />}
      <Outcome result={done} />
    </div>
  )
}


const DRAFT_STATE = { pending: ["Not sent", "warn"], submitted: ["Sent", "ok"], withdrawn: ["Withdrawn", "neutral"] }

function Contributions() {
  const c = useRead("/api/contributions")
  const drafts = c.data?.drafts ?? []
  return (
    <Loading state={c}>
      {c.data && (
        <>
          <div class="bar"><p class="lede">{drafts.length ? "Reports agenv drafted from what it found. Nothing is sent until you approve the exact text shown." : "No drafts yet. agenv contribute writes one from a finding."}</p><Refresh state={c} what="drafts" /></div>
          {drafts.map((d) => <Draft key={d.id} item={d} onChanged={c.reload} />)}
        </>
      )}
    </Loading>
  )
}

function Draft({ item, onChanged }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [result, setResult] = useState(null)
  const d = item.draft
  const [label, tone] = DRAFT_STATE[item.state] ?? [item.state, "neutral"]
  const withdraw = async () => {
    setBusy(true); setError(null)
    try { await apply("/api/contribute/withdraw", { id: item.id }); onChanged() } catch (x) { setError(x) } finally { setBusy(false) }
  }
  return (
    <section class="profile" aria-labelledby={"d-" + item.id}>
      <div class="bar">
        <h2 id={"d-" + item.id}>{d.title}</h2>
        <span class={"chip " + tone}>{label}</span>
      </div>
      <dl class="meta">
        <div><dt>Kind</dt><dd>{d.kind === "pull-request" ? "draft pull request" : "issue"}</dd></div>
        <div><dt>Goes to</dt><dd class="mono">{d.target}</dd></div>
        <div><dt>Preview</dt><dd class="mono">{shortDigest(d.preview)}</dd></div>
        {item.ref && <div><dt>Sent as</dt><dd class="mono">{item.ref}</dd></div>}
      </dl>
      <pre class="draft" aria-label={"Text of " + d.title}>{d.body}</pre>
      {item.state === "pending" && (
        <>
          {d.kind === "issue"
            ? <Consent count={1} noun="issue" label={"Send this issue"} verb="Send" doing="Sending" where={<>to <span class="mono">{d.target}</span> through your gh sign-in</>} digest={d.preview} path="/api/contribute/send" body={{ id: item.id }} onDone={(r) => { setResult(r); onChanged() }} onStale={() => onChanged()} />
            : <p class="muted">A pull request needs the branch holding your change: <code>agenv contribute --send {item.id} --approve {d.preview} --head &lt;branch&gt;</code></p>}
          <div class="row"><button type="button" class="quiet" disabled={busy} onClick={withdraw}>Withdraw {d.title}</button></div>
        </>
      )}
      {error && <p class="note bad" role="alert">{error.message}</p>}
      <Outcome result={result} />
    </section>
  )
}

