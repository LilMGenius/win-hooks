// Final wave F3, journey load: the profile's setting is planned, approved and written into the guest user's home with the home path expanded, and agenv ui then runs and serves its window.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest, seedProfile } from "../helpers/journey.mjs"

export const name = "journey-load"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-load runs only on a clean guest: node scripts/qa.mjs --case journey-load --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const p = await seedProfile(g)
  const plan = await g.agenv(["load", "--data-root", p.data])
  ctx.check("plan-asks-consent", plan.exit === 3 && plan.json?.plan?.actions?.length === 1, { exit: plan.exit })
  const loaded = await g.agenv(["load", "--data-root", p.data, "--approve", plan.json?.plan?.digest ?? "none"])
  const live = await g.read(p.live)
  ctx.check("load-exits-0", loaded.exit === 0 && loaded.json?.results?.every((r) => r.status === "changed"), { exit: loaded.exit, results: loaded.json?.results })
  ctx.check("setting-present-in-guest-home", Boolean(live) && live.includes(g.home.replaceAll("\\", "/") + "/.agenv-journey/cache"), { live })
  const ui = g.win
    ? await g.ps("$o = Join-Path $env:TEMP 'agenv-ui.txt'; $p = Start-Process -FilePath '" + g.exe + "' -ArgumentList 'ui','--data-root','" + p.data + "','--no-open' -RedirectStandardOutput $o -PassThru -WindowStyle Hidden; $u = $null; foreach ($i in 1..80) { Start-Sleep -Milliseconds 500; $t = Get-Content -Raw $o -ErrorAction SilentlyContinue; if ($t -match 'running at (http://127\\.0\\.0\\.1:\\d+)/') { $u = $Matches[1]; break } }; if (-not $u) { 'no-url'; Stop-Process -Id $p.Id -Force; exit 1 }; $alive = [bool](Get-Process -Id $p.Id -ErrorAction SilentlyContinue); $r = Invoke-WebRequest -UseBasicParsing $u/; Stop-Process -Id $p.Id -Force; [string]$alive + ' ' + $r.StatusCode + ' ' + [bool]($r.Content -match '<title>agenv</title>')")
    : await g.run(["/bin/sh", "-c", "out=$(mktemp); \"$1\" ui --data-root \"$2\" --no-open > \"$out\" 2>&1 & pid=$!; for i in $(seq 80); do u=$(grep -o 'http://127.0.0.1:[0-9]*' \"$out\" | head -1); [ -n \"$u\" ] && break; sleep 0.5; done; [ -z \"$u\" ] && { echo no-url; kill $pid; exit 1; }; alive=False; kill -0 $pid && alive=True; code=$(curl -s -o \"$out.b\" -w '%{http_code}' \"$u/\"); kill $pid; t=False; grep -q '<title>agenv</title>' \"$out.b\" && t=True; echo \"$alive $code $t\"", "sh", g.exe, p.data])
  const words = ui.stdout.trim().split(/\s+/)
  ctx.check("window-process-runs-and-serves", ui.exit === 0 && words[0] === "True" && words[1] === "200" && words[2] === "True", { exit: ui.exit, stdout: ui.stdout.trim() })
  await g.capture("after")
  finish(ctx, g)
}
