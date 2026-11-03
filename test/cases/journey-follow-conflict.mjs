// Final wave F3, journey follow-conflict: a person adopts a catalog profile that sets a tool's
// settings, changes that setting by hand, and the profile's next revision sets it to a third value;
// agenv follow exits 4 (conflict), leaves the person's file byte-identical and keeps the adoption
// on the revision they approved. No shipped adapter with a settings route detects as installed on
// a bare guest (public profiles carry only tool settings, and win-hooks needs its hosts and the
// network), so the journey stages the package source with one fixture adapter, settingtool
// (test/helpers/journey-follow, kept as .fixture files so node --test never imports them in
// place), and runs the real agenv CLI from it under the pinned Node.
// happy and failure run on this host in a temp home; failure leaves the setting as adopted, so the
// update applies and every conflict check must break. live runs the happy steps on a clean guest.
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
import { finish, onGuest, stateRoot } from "../helpers/journey.mjs"

export const name = "journey-follow-conflict"
export const tier = "F"

const ID = "journey-setup"
const NODE_VERSION = "v26.13.0"
const FIXTURES = path.join(ROOT, "test", "helpers", "journey-follow")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }

// The package source of the committed HEAD (never the shared working tree, which may hold another
// member's unfinished edits), its installed dependencies, the fixture adapter and the publisher.
async function stage(ctx) {
  const app = path.join(ctx.tmp("stage"), "app")
  mkdirSync(app, { recursive: true })
  const tar = path.join(ctx.tmp("archive"), "head.tar")
  const head = (await ctx.run("git", ["-C", ROOT, "rev-parse", "HEAD"])).stdout.toString().trim()
  await ctx.run("git", ["-C", ROOT, "archive", "--format=tar", "-o", tar, head, "bin", "src", "schemas", "adapters", "package.json"])
  await ctx.run(process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar", ["-xf", tar, "-C", app])
  cpSync(path.join(ROOT, "node_modules"), path.join(app, "node_modules"), { recursive: true })
  ctx.check("staged-committed-source", existsSync(path.join(app, "bin", "agenv.mjs")), { commit: head })
  mkdirSync(path.join(app, "adapters", "settingtool"), { recursive: true })
  cpSync(path.join(FIXTURES, "adapter.mjs.fixture"), path.join(app, "adapters", "settingtool", "adapter.mjs"))
  cpSync(path.join(FIXTURES, "publish.mjs.fixture"), path.join(app, "publish.mjs"))
  return app
}

// One journey over a surface s: s.node runs a script of the staged app, s.read and s.write touch
// a file, s.home and s.state are the home and agenv state the CLI acts on.
async function journey(ctx, s, { editByHand }) {
  const settings = s.join(s.home, ".settingtool.json")
  const agenv = (...args) => s.node([s.join(s.app, "bin", "agenv.mjs"), ...args, "--json"])
  const publish = async (theme) => json((await s.node([s.join(s.app, "publish.mjs"), s.catalog, theme])).stdout.trim())
  const rev1 = await publish("dark")
  const plan = await agenv("adopt", "--profile", ID)
  const adopted = await agenv("adopt", "--profile", ID, "--approve", plan.json?.plan?.digest ?? "none")
  ctx.check("adopted-setting-written", plan.exit === 3 && adopted.exit === 0 && json((await s.read(settings)) ?? "")?.theme === "dark", { plan: plan.exit, adopt: adopted.exit, results: adopted.json?.results })
  if (editByHand) { await s.write(settings, JSON.stringify({ theme: "solarized" })); s.note?.("# the person sets theme solarized in ~/.settingtool.json by hand") }
  const mine = await s.read(settings)
  const rev2 = await publish("light")
  let followed = await agenv("follow", "--profile", ID)
  const first = followed.exit
  if (followed.exit === 3) followed = await agenv("follow", "--profile", ID, "--approve", followed.json?.plan?.digest ?? "none")
  const results = followed.json?.results ?? []
  ctx.check("follow-conflict-exits-4", followed.exit === 4 && results.length === 1 && results[0].status === "conflict" && /--keep config:settingtool\/settings/.test(results[0].summary ?? ""), { first, exit: followed.exit, results })
  const after = await s.read(settings)
  ctx.check("user-data-unmodified", after !== null && after === mine, { before: mine, after })
  const adoption = json((await s.read(s.join(s.state, "adoptions", ID + ".json"))) ?? "")
  ctx.check("adoption-stays-on-approved-revision", Boolean(rev1?.digest) && rev1.digest !== rev2?.digest && adoption?.revision?.digest === rev1.digest, { approved: rev1?.digest, offered: rev2?.digest, recorded: adoption?.revision?.digest })
}

async function hostSurface(ctx) {
  const app = await stage(ctx)
  const catalog = ctx.tmp("catalog")
  const env = ctx.env({ AGENV_CATALOG_ROOT: catalog })
  const state = process.platform === "win32" ? path.join(ctx.home, "AppData", "Local", "show-me-the-env") : path.join(ctx.home, ".local", "state", "show-me-the-env")
  const node = async (argv) => { const r = await ctx.run(process.execPath, argv, { env, expectExit: "any" }); const out = r.stdout.toString("utf8"); return { exit: r.record.exit, stdout: out, json: json(out.trim()) } }
  const read = async (f) => { try { return readFileSync(f, "utf8") } catch { return null } }
  const write = async (f, t) => writeFileSync(f, t)
  return { app, catalog, home: ctx.home, state, join: path.join, node, read, write }
}

export async function happy(ctx) {
  await journey(ctx, await hostSurface(ctx), { editByHand: true })
}

export async function failure(ctx) {
  ctx.expectFail(["adoption-stays-on-approved-revision", "follow-conflict-exits-4", "user-data-unmodified"])
  await journey(ctx, await hostSurface(ctx), { editByHand: false })
}

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const app = await stage(ctx)
  const plat = g.win ? "win-x64" : "linux-x64"
  const downloads = process.env.AGENV_NODE_DOWNLOADS
  if (!downloads) return ctx.inconclusive("AGENV_NODE_DOWNLOADS names no folder holding the pinned Node archives and SHASUMS256.txt")
  const file = "node-" + NODE_VERSION + "-" + plat + (g.win ? ".zip" : ".tar.xz")
  const sha = createHash("sha256").update(readFileSync(path.join(downloads, file))).digest("hex")
  ctx.check("pinned-node-archive", readFileSync(path.join(downloads, "SHASUMS256.txt"), "utf8").includes(sha + "  " + file), { file, sha256: sha })
  const nodeDir = g.join(g.base, "node")
  const archive = g.join(g.base, file)
  const psq = (s) => "'" + String(s).replaceAll("'", "''") + "'"
  const pushedApp = await g.push(app, g.join(g.base, "app"))
  const pushedNode = await g.push(path.join(downloads, file), archive)
  const unpacked = g.win
    ? await g.ps("Expand-Archive -LiteralPath " + psq(archive) + " -DestinationPath " + psq(nodeDir) + " -Force; 'ok'", { timeoutMs: 600_000 })
    : await g.run(["/bin/sh", "-c", "mkdir -p \"$1\" && tar -xJf \"$2\" -C \"$1\"", "sh", nodeDir, archive], { timeoutMs: 600_000 })
  ctx.check("fixture-package-staged-in-guest", pushedApp && pushedNode && unpacked.exit === 0, { reason: "no shipped adapter with a settings route detects as installed on a clean guest, so the real agenv CLI runs from the package source with the settingtool fixture adapter", app: pushedApp, node: pushedNode, unpack: unpacked.exit })
  const exe = g.win ? g.join(nodeDir, "node-" + NODE_VERSION + "-" + plat, "node.exe") : g.join(nodeDir, "node-" + NODE_VERSION + "-" + plat, "bin", "node")
  const catalog = g.join(g.base, "catalog")
  const node = async (argv) => {
    const r = g.win
      ? await g.ps("$env:AGENV_CATALOG_ROOT = " + psq(catalog) + "; & " + psq(exe) + " " + argv.map(psq).join(" ") + "; exit $LASTEXITCODE", { timeoutMs: 600_000 })
      : await g.run(["/usr/bin/env", "AGENV_CATALOG_ROOT=" + catalog, exe, ...argv], { timeoutMs: 600_000 })
    const out = { ...r, json: json(r.stdout.trim()) }
    const shown = argv.map((a) => String(a).replace(g.join(g.base, "app") + (g.win ? "\\" : "/"), "")).join(" ")
    g.transcript.push("$ " + shown, "  exit " + out.exit + "  status " + (out.json?.status ?? "-") + (out.json?.results ? "  results " + out.json.results.map((x) => x.status + (x.summary ? ": " + x.summary.slice(0, 90) : "")).join(", ") : ""))
    return out
  }
  const note = (t) => g.transcript.push(t)
  await journey(ctx, { app: g.join(g.base, "app"), catalog, home: g.home, state: stateRoot(g), join: g.join, node, read: g.read, write: g.write, note }, { editByHand: true })
  await g.capture("after")
  finish(ctx, g)
}
