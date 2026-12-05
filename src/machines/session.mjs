// The runner side of the queue, seen from this machine: a runner's load, one agent session started there, the sessions' state, a
// session's results brought home, and the inputs a session gets. A runner holds no sign-in, key or token: a session reaches the model
// through a route on the runner (routes in the fleet settings), and its commits stay on a branch of its own clone there until the person
// fetches, reads and signs them here. Every value of the person's machines comes from the fleet settings (queue.mjs readFleet).
// Runners are Windows machines reached over SSH; every remote step is a PowerShell script sent as -EncodedCommand.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { whichAll } from '../adapters.mjs';
import { findGit, gitIn } from '../git.mjs';
import { looksSecret, secretNamed } from '../redact.mjs';
import { run } from '../runtime.mjs';
import { carrySession, sessionWork } from './carry.mjs';
import { localRoster, UNREACHABLE } from './queue.mjs';
import { repositoryName } from './remote-run.mjs';
import { sshProgram, sshTransport } from './transport.mjs';

// The half that runs on the runner, copied to <runner root>/bin under its own name when the runner's copy differs.
const WRAPPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'session-run.mjs');
const WRAPPER_NAME = 'agenv-session-run.mjs';
// The guard every non-interactive bash of a session sources through BASH_ENV: it refuses kills by image name or filter (runner-guard.sh).
const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner-guard.sh');
const GUARD_NAME = 'runner-guard.sh';
// An input file larger than this is a raw stream or a media file a reading session does not open whole.
const FILE_MAX = 8 * 1024 * 1024;
// About a minute of copying over a home network per unit.
const INPUT_MAX = 900 * 1024 * 1024;
// A folder this large goes once per runner as one archive and is linked into each session: 319 MB copied file by file took 3.5 minutes.
const SHARED_MIN = 50 * 1024 * 1024;
const SKIP_EXT = new Set(['.webm', '.mp4', '.tgz', '.zip', '.b64', '.wasm', '.gz']);
// A pass waits on its fetches. On 2026-12-02 a fetch took 6 to 20 s, and one scp of a nested work tree a session left in work/out
// (20,800 files, 413 MB) held a pass nine minutes, so the copies of one fetch share two minutes, six times the slowest normal fetch.
export const FETCH_MS = 120_000;

const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const win = (p) => String(p).replaceAll('/', '\\');
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
// Win32_ProcessStartup priority classes; a process started below Normal passes its class on to what it starts.
const PRIORITY_CLASS = { Idle: 64, BelowNormal: 16384, Normal: 32, AboveNormal: 32768 };

// The programs a runner is reached with: ssh, the scp beside it, tar and git.
export async function runnerTools(env = process.env) {
  const ssh = await sshProgram(env);
  const scp = path.join(path.dirname(ssh), process.platform === 'win32' ? 'scp.exe' : 'scp');
  const [tar] = await whichAll('tar', { env });
  return { ssh, scp, tar, git: await findGit(env), env };
}

export async function ps(tools, host, script, timeoutMs = 120_000) {
  const r = await run({ executable: tools.ssh, args: ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'powershell -NoProfile -NonInteractive -EncodedCommand ' + Buffer.from(script, 'utf16le').toString('base64')], env: tools.env, timeoutMs });
  return { ok: r.exit === 0, exit: r.exit, out: r.stdout.text, err: r.stderr.text.replace(/#< CLIXML[\s\S]*$/, '').trim() };
}
async function scp(tools, args, timeoutMs = 1_800_000) {
  const r = await run({ executable: tools.scp, args: ['-q', '-r', '-o', 'BatchMode=yes', ...args], env: tools.env, timeoutMs });
  return { ok: r.exit === 0, timedOut: r.timedOut, err: r.stderr.text.trim() };
}

// One line of a runner's load: how many agent CLIs run under the runner folder, free memory in GB and the sessions whose wrapper is alive;
// a second line names the skills a session there can load, the folders with a SKILL.md in the runner user's ~/.claude/skills.
// A running session is a running agent CLI under the runner folder, the count the load line and the start check both read.
const cliCount = (root, cliName) => '@(Get-CimInstance Win32_Process -Filter "Name=' + q(cliName) + '" | Where-Object { $_.ExecutablePath -like ' + q(win(root) + '\\agents\\*') + ' }).Count';
// On a runner whose sessions run below Normal, every process of the runner folder still at Normal (a session started before the limit was
// set, or one started by hand), and every process under it, is lowered to that class; the line after the load says how many.
function lowerScript(root, priority) {
  const r = win(root);
  return '; $all = @(Get-CimInstance Win32_Process); $kids = @{}; foreach ($p in $all) { $k = [int]$p.ParentProcessId; if (-not $kids.ContainsKey($k)) { $kids[$k] = @() }; $kids[$k] += $p }; '
    + '$todo = New-Object System.Collections.Queue; foreach ($p in $all) { if (($p.ExecutablePath -and $p.ExecutablePath -like ' + q(r + '\\*') + ') -or ($p.CommandLine -and ($p.CommandLine -like ' + q('*' + r + '\\sessions\\*') + ' -or $p.CommandLine -like ' + q('*' + root + '/sessions/*') + '))) { $todo.Enqueue([int]$p.ProcessId) } }; '
    + '$seen = @{}; $low = 0; while ($todo.Count) { $x = $todo.Dequeue(); if ($seen.ContainsKey($x) -or $x -eq $PID) { continue }; $seen[$x] = 1; try { $g = Get-Process -Id $x -ErrorAction Stop; if ($g.PriorityClass -eq ' + q('Normal') + ') { $g.PriorityClass = ' + q(priority) + '; $low++ } } catch {}; if ($kids.ContainsKey($x)) { foreach ($c in $kids[$x]) { $todo.Enqueue([int]$c.ProcessId) } } }; '
    + "'LOWERED ' + $low";
}
export function loadScript(root, cliName, priority = null) {
  return '$p = ' + cliCount(root, cliName) + '; '
    + '$f = [Math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1MB, 1); '
    + String.raw`$n = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*session-run.mjs*' } | ForEach-Object { if ($_.CommandLine -match 'sessions[\\/]([^\\/ "]+)') { $matches[1] } } | Sort-Object -Unique); `
    + '"$p $f " + ($n -join \',\'); '
    + String.raw`'SKILLS ' + (@(Get-ChildItem (Join-Path $HOME '.claude\skills') -Directory -ErrorAction SilentlyContinue | Where-Object { Test-Path (Join-Path $_.FullName 'SKILL.md') } | ForEach-Object { $_.Name }) -join ',')`
    + (priority === 'Idle' || priority === 'BelowNormal' ? lowerScript(root, priority) : '');
}

export function parseLoad(text) {
  const m = String(text).match(/(\d+) ([\d.]+) ?([^\r\n]*)/), s = String(text).match(/^SKILLS ([^\r\n]*)/m);
  const lowered = Number((String(text).match(/^LOWERED (\d+)/m) ?? [, 0])[1]);
  return m ? { running: Number(m[1]), freeGB: Number(m[2]), names: m[3].trim() ? m[3].trim().split(',') : [], skills: s ? new Set(s[1].split(',').filter(Boolean)) : null, lowered } : null;
}

// lower: false reads without lowering any priority, as a shadow pass does.
export async function readLoads(fleet, tools, { lower = true } = {}) {
  const cliName = path.basename(fleet.agentCli);
  return Object.fromEntries(await Promise.all(fleet.runners.map(async (r) => [r.id, parseLoad((await ps(tools, r.host, loadScript(fleet.root, cliName, lower ? r.priority : null), 60_000)).out)])));
}

// One line a session: done or running, minutes since its last output, and how often its wrapper continued it.
export function statusScript(root, name) {
  return [
    'Get-ChildItem ' + q(root + '/sessions') + ' -Directory ' + (name ? '-Filter ' + q(name) : '') + ' -ErrorAction SilentlyContinue | ForEach-Object { $d = $_.FullName; $s = $null; $c = $null',
    'if (Test-Path "$d/out/status.json") { $s = Get-Content -Raw "$d/out/status.json" | ConvertFrom-Json }',
    'if (Test-Path "$d/out/continues.json") { $c = Get-Content -Raw "$d/out/continues.json" | ConvertFrom-Json }',
    "$k = if ($c) { ', continued ' + $c.count + ' of ' + $c.cap + ' (' + $c.phase + ')' } else { '' }",
    "$p = if (Test-Path \"$d/pid.txt\") { (Get-Content \"$d/pid.txt\").Split(' ')[0] } else { '' }",
    '$alive = $p -and (Get-Process -Id $p -ErrorAction SilentlyContinue)',
    '$ev = Get-Item "$d/out/stream.jsonl" -ErrorAction SilentlyContinue',
    "$_.Name + ' | ' + $(if (Test-Path \"$d/out/DONE\") { 'done exit ' + $s.exit + $(if ($s.timedOut) { ', time limit' } else { '' }) + ', ' + $s.turns + ' turns, ' + [math]::Round($s.durationMs / 1000) + ' s, cli estimate $' + $s.costUsdByCli + $k } elseif ($alive) { 'running since ' + (Get-Item \"$d/pid.txt\").LastWriteTime.ToString('HH:mm:ss') + ', ' + [math]::Round($ev.Length / 1KB) + ' KB of events, last output ' + [math]::Round(((Get-Date) - $ev.LastWriteTime).TotalMinutes) + ' min ago' + $k } else { 'stopped without DONE' + $k }) }",
  ].join('; ');
}

// ssh exits 255 when it never reached the runner, so an empty answer then says nothing about the session (queue.mjs keeps it launched).
export async function sessionStatus(fleet, tools, runner, name) {
  const r = await ps(tools, runner.host, statusScript(fleet.root, name));
  if (!r.out && r.exit === 255) return UNREACHABLE + ': ' + (r.err.split(/\r?\n/)[0] || 'ssh exit 255') + ')\n';
  return r.out || '(no session)\n';
}

// The finished sessions of a runner: each folder of <root>/sessions with out/DONE, and when DONE was written. [{ name, doneAt }]
export function doneScript(root) {
  return 'Get-ChildItem ' + q(root + '/sessions') + " -Directory -ErrorAction SilentlyContinue | ForEach-Object { $f = Join-Path $_.FullName 'out/DONE'; if (Test-Path $f) { $_.Name + ' ' + (Get-Item $f).LastWriteTimeUtc.ToString('o') } }";
}
export const parseDone = (text) => String(text).split(/\r?\n/).map((l) => /^(\S+) (\S+)$/.exec(l.trim())).filter(Boolean).map((m) => ({ name: m[1], doneAt: Date.parse(m[2]) })).filter((s) => Number.isFinite(s.doneAt));
export async function doneSessions(fleet, tools, runner) {
  return parseDone((await ps(tools, runner.host, doneScript(fleet.root))).out);
}

// https://<host>/<owner>/<name>.git from a remote URL, with any user or token in it left out, so no credential can reach a runner.
export function publicRemote(url) {
  const s = String(url ?? '').trim();
  const m = s.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/) ?? s.match(/^(?:ssh:\/\/)?[^@/]+@([^:/]+)[:/](.+?)(?:\.git)?\/?$/);
  return m ? 'https://' + m[1] + '/' + m[2] + '.git' : null;
}

// Files of a folder whose name or first megabyte looks like a credential; such a folder never leaves this machine.
export function secretFiles(dir) {
  const bad = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p).replaceAll('\\', '/');
      if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules') walk(p); continue; }
      if (secretNamed(rel)) bad.push(rel);
      else if (fs.statSync(p).size < 1048576 && looksSecret(fs.readFileSync(p, 'utf8'))) bad.push(rel);
    }
  };
  walk(dir);
  return bad;
}

// What the wrapper on the runner reads to start the session (session-run.mjs readLaunch).
export function launchFile(fleet, { mode, model, minutes, effort }) {
  const env = fleet.root ? { BASH_ENV: fleet.root + '/bin/' + GUARD_NAME, ...fleet.sessionEnv } : fleet.sessionEnv;
  return { mode, model, minutes, effort: effort ?? null, cli: win(fleet.agentCli), cliVersion: fleet.cliVersion, routes: fleet.routes, token: fleet.token, env, pathPrefix: fleet.sessionPath, ...fleet.sessionPrompts };
}

// Starts the wrapper through WMI, so the session outlives the SSH connection, at the runner's priority class when it has one.
export function startScript(cmd, cwd, priority = null) {
  const startup = PRIORITY_CLASS[priority] ? '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ PriorityClass = [uint32]' + PRIORITY_CLASS[priority] + ' }; ' : '';
  return startup + '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ' + q(cmd) + '; CurrentDirectory = ' + q(cwd) + (startup ? '; ProcessStartupInformation = [ciminstance]$si' : '') + " }; 'rc ' + $r.ReturnValue + ' pid ' + $r.ProcessId";
}

// The start check's first step: the machine ssh reached answers with its own name, and one the register names as the leader refuses, so
// an ssh alias that resolves to the leader (a LAN or tailnet alias, localhost) starts nothing there. Empty when no leader is known.
export function leaderCheck(leaders = []) {
  const names = leaders.filter((n) => /^[\w.-]+$/.test(String(n)));
  return names.length ? 'if (@(' + names.map(q).join(',') + ") -contains $env:COMPUTERNAME) { 'leader ' + $env:COMPUTERNAME } else" : '';
}

// Starts one session: checks the runner can take it, makes its folder, sends the prompt, the launch settings and the wrapper, checks the
// commit out on a branch of its own clone, copies or links its inputs and starts the wrapper detached. { ok, message, exists }: exists is
// live or cut when a folder of that name is already there, by whether the wrapper its pid.txt names still runs. A runner that is the leader
// (queue.mjs leaderOf), or whose ssh answers from a machine the register names as the leader, is refused before anything is sent, whoever
// starts it: the queue, agenv run --session --runner <id> or --runner auto. io holds this function's own runner calls (the checkout keeps its
// own), so a test can stand in for the runner.
export async function startSession(fleet, tools, runner, { name, promptFile, repoDir = null, sha = null, mode = 'write', model, effort = null, minutes = 60, branch = null, inputsDir = null, links = [], cap = runner.cap ?? fleet.cap }, io = { ps, scp }) {
  const fail = (message) => ({ ok: false, message });
  if (runner.leader) return fail(runner.id + ' is the leader (' + runner.leader + '); no session starts there');
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)) return fail('a session name is lowercase letters, digits and dashes, at most 48');
  if (!/^(?:[A-Za-z0-9._:-]+|xai\/grok-[A-Za-z0-9._-]+)$/.test(model ?? '') || !(minutes > 0 && minutes <= 240)) return fail('a session takes a model name and 1 to 240 minutes');
  if (branch && !/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,79}$/.test(branch)) return fail('a branch name was expected, got ' + branch);
  if (!fs.existsSync(promptFile)) return fail('no prompt file ' + promptFile);
  const D = fleet.root + '/sessions/' + name;
  // GPT and Grok both answer through the opencodex route (routes.gpt); every other model through the Claude route.
  const base = /^(?:gpt-|(?:xai\/)?grok-)/i.test(model) ? fleet.routes.gpt : fleet.routes.claude;
  if (!base) return fail('no model route configured for ' + model);
  const route = base.replace(/\/$/, '');
  const cliName = path.basename(fleet.agentCli);
  // The runner can take it: the name is free, the CLI is installed, the runner is under its cap and the model route answers.
  const lead = leaderCheck(fleet.leaders);
  // lead ends with "else", so the check below continues it as elseif.
  const pre = await io.ps(tools, runner.host, lead + 'if (Test-Path ' + q(D) + ') { $w = if (Test-Path ' + q(D + '/pid.txt') + ') { (Get-Content ' + q(D + '/pid.txt') + ").Split(' ')[0] } else { '' }; if ($w -and (Get-Process -Id $w -ErrorAction SilentlyContinue)) { 'exists live' } else { 'exists cut' } } elseif (-not (Test-Path " + q(fleet.agentCli) + ")) { 'no cli' } else { $n = " + cliCount(fleet.root, cliName) + '; if ($n -ge ' + Number(cap) + ") { 'full ' + $n } else { try { 'relay ' + (Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 " + q(route + '/v1/models') + ' -Headers @{ authorization = ' + q('Bearer ' + fleet.token) + " }).StatusCode } catch { 'relay down' } } }");
  const said = pre.out.trim();
  if (said.startsWith('leader ')) return fail(runner.id + ' (' + runner.host + ') answers as ' + said.slice(7) + ', the leader in the register; no session starts there');
  if (said.startsWith('exists')) return { ...fail('a session named ' + name + ' already exists on ' + runner.id + (said === 'exists live' ? ', its wrapper running' : ', no wrapper running')), exists: said.slice(7) };
  if (said === 'no cli') return fail(runner.id + ' has no agent CLI at ' + fleet.agentCli);
  if (said.startsWith('full')) return fail(runner.id + ' is full: ' + said.slice(5) + ' sessions running, cap ' + cap);
  if (said !== 'relay 200') return fail(runner.id + ' cannot reach the model route ' + route + ' (' + (said || pre.err || 'no answer') + ')');
  const mk = await io.ps(tools, runner.host, 'New-Item -ItemType Directory -Force ' + ['work', 'out', 'config', 'tmp'].map((d) => q(D + '/' + d)).join(',') + ' | Out-Null; [IO.File]::WriteAllText(' + q(D + '/launch.json') + ', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(' + q(b64(JSON.stringify(launchFile(fleet, { mode, model, minutes, effort }), null, 1) + '\n')) + "))); 'ok'");
  if (!mk.out.includes('ok')) return fail('could not make ' + D + ' on ' + runner.id + ': ' + mk.err.slice(0, 200));
  if (!(await io.scp(tools, [promptFile, runner.host + ':' + D + '/prompt.txt'])).ok) return fail('the prompt copy to ' + runner.id + ' failed');
  // The wrapper and the bash guard are copied only when the runner's copy differs, and then by a rename, so a launch beside other launches
  // never truncates a file under a session that is starting.
  for (const [file, fileName, what] of [[WRAPPER, WRAPPER_NAME, 'session wrapper'], [GUARD, GUARD_NAME, 'bash guard']]) {
    const want = createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
    const target = fleet.root + '/bin/' + fileName;
    const have = (await io.ps(tools, runner.host, 'if (Test-Path ' + q(target) + ') { (Get-FileHash -Algorithm SHA256 -LiteralPath ' + q(target) + ").Hash } else { 'none' }")).out.trim();
    if (have === want) continue;
    const tmp = target + '.' + name + '.tmp';
    await io.ps(tools, runner.host, 'New-Item -ItemType Directory -Force ' + q(fleet.root + '/bin') + ' | Out-Null');
    if (!(await io.scp(tools, [file, runner.host + ':' + tmp])).ok) return fail('the ' + what + ' copy to ' + runner.id + ' failed');
    if (!(await io.ps(tools, runner.host, 'Move-Item -Force -LiteralPath ' + q(tmp) + ' -Destination ' + q(target) + "; 'moved'")).out.includes('moved')) return fail('the ' + what + ' rename on ' + runner.id + ' failed');
  }
  if (repoDir) {
    const checkedOut = await checkout(fleet, tools, runner, { D, name, repoDir, sha, branch: branch ?? 'fleet/' + name });
    if (!checkedOut.ok) return checkedOut;
  }
  if (inputsDir) {
    const bad = secretFiles(inputsDir);
    if (bad.length) return fail('these input files look like credentials and stay here: ' + bad.slice(0, 10).join(', '));
    // Into an inputs folder that does not exist yet, so the folder's contents land flat in it.
    const c = await io.scp(tools, [path.resolve(inputsDir), runner.host + ':' + D + '/work/inputs']);
    if (!c.ok) return fail('the inputs copy to ' + runner.id + ' failed: ' + c.err.slice(0, 200));
  }
  // A large input is one read-only copy per runner under <root>/shared, linked into the session's inputs as a junction. Removing a session
  // folder must delete the junction itself first (cmd /c rmdir), never recurse through it.
  for (const { rel, target } of links) {
    if (!/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(rel) || rel.split('/').includes('..') || !target?.startsWith(fleet.root + '/shared/')) return fail('a link takes a path under inputs and a shared copy under ' + fleet.root + '/shared');
    const at = D + '/work/inputs/' + rel;
    const o = await io.ps(tools, runner.host, 'if (-not (Test-Path ' + q(target + '/.shared-stamp') + ")) { 'no shared copy' } else { New-Item -ItemType Directory -Force (Split-Path " + q(at) + ') | Out-Null; if (-not (Test-Path ' + q(at) + ')) { New-Item -ItemType Junction -Path ' + q(at) + ' -Target ' + q(win(target)) + ' | Out-Null }; (Get-Item ' + q(at) + ').LinkType }');
    if (o.out.trim() !== 'Junction') return fail('link ' + rel + ' failed: ' + (o.out + o.err).trim().slice(0, 200));
  }
  const cmd = '"' + win(fleet.runnerNode) + '" ' + win(fleet.root + '/bin/' + WRAPPER_NAME) + ' ' + win(D);
  const st = await io.ps(tools, runner.host, startScript(cmd, win(D), runner.priority));
  if (!/rc 0 pid \d+/.test(st.out)) return fail('start failed: ' + (st.out + st.err).trim().slice(0, 200));
  return { ok: true, message: name + ' started on ' + runner.id + ' (' + st.out.trim() + (runner.priority ? ', ' + runner.priority : '') + '), ' + mode + ' mode, model ' + model + ', at most ' + minutes + ' min, folder ' + D };
}

// The commit goes to a bare copy of the repository on the runner under refs/fleet/<name>, and the session's clone checks it out on its own
// branch, with the person's name for commits, origin naming the public repository (the runner holds no login, so a fetch from it fails at
// once) and the repository's own hooks.
async function checkout(fleet, tools, runner, { D, name, repoDir, sha, branch }) {
  const fail = (message) => ({ ok: false, message });
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) return fail('a full commit id was expected, got ' + sha);
  const repo = await repositoryName(tools.git, repoDir, tools.env);
  const bare = fleet.root + '/' + repo + '.git';
  await ps(tools, runner.host, 'if (-not (Test-Path ' + q(bare + '/HEAD') + ')) { git init --bare --quiet ' + q(bare) + ' }');
  const t = sshTransport({ host: runner.host, root: fleet.root, repo, ssh: tools.ssh });
  const push = await run({ executable: tools.git, args: ['-C', repoDir, 'push', '--no-verify', '--quiet', '--force', ...t.pushArgs, t.remoteUrl, sha + ':refs/fleet/' + name], env: { ...tools.env, ...t.pushEnv }, timeoutMs: 600_000 });
  if (push.exit !== 0) return fail('push to ' + t.remoteUrl + ' failed: ' + push.stderr.text.trim().slice(0, 200));
  const who = async (key) => (await gitIn(tools.git, repoDir, ['config', key], tools.env)).out.trim();
  const W = 'git -C ' + q(D + '/work') + ' ';
  const co = await ps(tools, runner.host, 'git clone --quiet --no-checkout ' + q(bare) + ' ' + q(D + '/work') + ' 2>&1; ' + W + "fetch --quiet origin '+refs/fleet/" + name + ':refs/fleet/' + name + "' 2>&1; " + W + '-c advice.detachedHead=false checkout --quiet -b ' + q(branch) + ' ' + sha + ' 2>&1; ' + W + 'config user.name ' + q(await who('user.name')) + '; ' + W + 'config user.email ' + q(await who('user.email')) + '; Add-Content ' + q(D + '/work/.git/info/exclude') + " '/inputs/','/out/','/STATUS.md'; Set-Content " + q(D + '/branch.txt') + ' ' + q(branch) + '; ' + W + 'rev-parse HEAD', 600_000);
  if (!co.out.includes(sha)) return fail('checkout on ' + runner.id + ' failed: ' + (co.out + co.err).trim().slice(-300));
  const remote = publicRemote((await gitIn(tools.git, repoDir, ['remote', 'get-url', 'origin'], tools.env)).out);
  if (remote) {
    const o = await ps(tools, runner.host, W + 'remote rename origin runner; ' + W + 'remote add origin ' + q(remote) + '; ' + W + 'config credential.interactive never; ' + W + 'remote get-url origin');
    if (!o.out.includes(remote)) return fail('origin on ' + runner.id + ' not set: ' + (o.out + o.err).trim().slice(-200));
  }
  // A clone does not carry local config, so the hooks folder the person's checkout sets is set again when that folder is in the commit.
  const hooksPath = (await gitIn(tools.git, repoDir, ['config', '--get', 'core.hooksPath'], tools.env)).out.trim();
  if (hooksPath && /^[A-Za-z0-9._\/-]+$/.test(hooksPath)) await ps(tools, runner.host, 'if (Test-Path ' + q(D + '/work/' + hooksPath) + ') { ' + W + 'config core.hooksPath ' + q(hooksPath) + ' }');
  return { ok: true };
}

// The runner's half of bringing work/out home. It names each folder under it that holds a git work tree or repository, node_modules or
// a link (a session made it, and its files are no result), and when there is one it copies the rest to <stage>/out with robocopy, so one
// copy brings it home. Prints NONE (no such folder), CLEAN (nothing to leave out), or a SKIP <path> line each and then STAGED.
export function outStageScript(dir, stage) {
  return '$o = [IO.Path]::GetFullPath(' + q(dir) + '); $s = [IO.Path]::GetFullPath(' + q(stage) + "); if (-not (Test-Path -LiteralPath $o -PathType Container)) { 'NONE'; return }; "
    + '$skip = New-Object System.Collections.Generic.List[string]; $todo = New-Object System.Collections.Stack; $todo.Push($o); '
    + 'while ($todo.Count) { $d = $todo.Pop(); $kids = @(); try { $kids = [IO.Directory]::GetDirectories($d) } catch {}; foreach ($c in $kids) { '
    + '$n = [IO.Path]::GetFileName($c); $link = ([IO.File]::GetAttributes($c) -band [IO.FileAttributes]::ReparsePoint) -ne 0; '
    + "if ($link -or $n -eq 'node_modules' -or $n -eq '.git' -or (Test-Path -LiteralPath (Join-Path $c '.git'))) { $skip.Add($c) } else { $todo.Push($c) } } }; "
    + "if (-not $skip.Count) { 'CLEAN'; return }; foreach ($c in $skip) { 'SKIP ' + $c.Substring($o.Length + 1).Replace([string][char]92, '/') }; "
    + 'if (Test-Path -LiteralPath $s) { Remove-Item -LiteralPath $s -Recurse -Force }; '
    + "$x = @($o, (Join-Path $s 'out'), '/E', '/XJ', '/R:0', '/W:0', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD') + $skip; robocopy @x | Out-Null; "
    + "if ($LASTEXITCODE -lt 8) { 'STAGED' } else { 'STAGE FAILED ' + $LASTEXITCODE }";
}

// Brings a session home: its out/ folder and prompt, a STATUS.md it wrote in the session folder, its working folder's STATUS.md and out/
// without what outStageScript leaves on the runner, and each --also path of its working folder, every copy within one FETCH_MS; names the
// branch to fetch, read and sign here. { ok, lines, fetch, tip }. io holds the runner calls, so a test can stand in for the runner.
export async function fetchSession(fleet, tools, runner, name, dest, also = [], io = { ps, scp }) {
  const D = fleet.root + '/sessions/' + name, work = path.join(dest, 'work');
  const lines = [];
  const until = Date.now() + FETCH_MS, minutes = FETCH_MS / 60000 + ' min';
  // What the fetch has left of its time box, at least ten seconds, so a small copy after a slow one still gets its turn.
  const left = () => Math.min(FETCH_MS, Math.max(10_000, until - Date.now()));
  fs.mkdirSync(dest, { recursive: true });
  const c = await io.scp(tools, [runner.host + ':' + D + '/out', runner.host + ':' + D + '/prompt.txt', dest + '/'], left());
  if (!c.ok) return { ok: false, lines: ['copy failed: ' + (c.timedOut ? 'not done within ' + minutes : c.err.slice(0, 200))] };
  if ((await io.ps(tools, runner.host, 'Test-Path ' + q(D + '/STATUS.md'), left())).out.trim() === 'True') await io.scp(tools, [runner.host + ':' + D + '/STATUS.md', dest + '/'], left());
  const has = (await io.ps(tools, runner.host, "foreach ($p in 'STATUS.md','out') { if (Test-Path (" + q(D + '/work/') + ' + $p)) { $p } }', left())).out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (has.length) fs.mkdirSync(work, { recursive: true });
  if (has.includes('STATUS.md') && !(await io.scp(tools, [runner.host + ':' + D + '/work/STATUS.md', work + '/'], left())).ok) lines.push('work/STATUS.md not copied');
  if (has.includes('out')) {
    const stage = fleet.root + '/fetch-stage/' + name;
    const plan = (await io.ps(tools, runner.host, outStageScript(D + '/work/out', stage), left())).out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    const skipped = plan.filter((l) => l.startsWith('SKIP ')).map((l) => l.slice(5)), staged = plan.includes('STAGED');
    const from = staged ? stage + '/out' : plan.includes('CLEAN') ? D + '/work/out' : null;
    if (skipped.length) lines.push('work/out left on the runner: ' + skipped.join(', ') + ' (a nested work tree, node_modules or a link)');
    if (!from) lines.push('work/out not copied: the runner did not stage it (' + (plan.at(-1) ?? 'no answer') + ')');
    else if (!(await io.scp(tools, [runner.host + ':' + from, work + '/'], left())).ok) lines.push('work/out not copied within ' + minutes + '; copy it by hand: scp -r ' + runner.host + ':' + D + '/work/out ' + work + '/');
    if (staged) await io.ps(tools, runner.host, 'Remove-Item -LiteralPath ' + q(stage) + ' -Recurse -Force -ErrorAction SilentlyContinue', left());
  }
  lines.push(name + ' copied to ' + dest);
  for (const a of also) {
    const [rel, as] = a.split('=');
    if (!/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(rel) || rel.split('/').includes('..')) { lines.push('--also ' + a + ': a relative path inside the working folder was expected'); continue; }
    const to = path.join(dest, as || path.basename(rel));
    fs.rmSync(to, { recursive: true, force: true });
    const w = await io.scp(tools, [runner.host + ':' + D + '/work/' + rel, to], left());
    lines.push(w.ok ? 'work/' + rel + ' copied to ' + to : 'work/' + rel + ' not copied: ' + w.err.slice(0, 160));
  }
  const branch = (await io.ps(tools, runner.host, 'if (Test-Path ' + q(D + '/branch.txt') + ') { (Get-Content ' + q(D + '/branch.txt') + ').Trim() }', left())).out.trim() || 'fleet/' + name;
  // The full ref: the clone also holds refs/fleet/<name>, the base this machine pushed, and git resolves a short fleet/<name> to that first.
  const tip = (await io.ps(tools, runner.host, 'git -C ' + q(D + '/work') + ' rev-parse --verify --quiet ' + q('refs/heads/' + branch), left())).out.trim();
  if (!/^[0-9a-f]{40}$/.test(tip)) return { ok: true, lines };
  const fetch = 'git fetch --upload-pack="git upload-pack" ' + runner.host + ':' + D + '/work refs/heads/' + branch;
  lines.push('a branch to read and sign here: ' + fetch + '  (tip ' + tip + ')');
  return { ok: true, lines, fetch, tip };
}

// The terminal wrapper record separates actual session failure from errors earlier in a recovered run.
export async function fetchEnded(fleet, tools, runner, name) {
  const dest = path.join(fleet.resultsDir, name);
  const r = await fetchSession(fleet, tools, runner, name, dest, ['STATUS.md']);
  const read = file => {
    try { return fs.readFileSync(path.join(dest, file), 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
  };
  const last = read('STATUS.md').trim().split(/\r?\n/).at(-1) ?? '';
  let status = {};
  if (r.ok) {
    try { status = JSON.parse(read('out/status.json') || '{}') ?? {}; }
    catch (e) { if (!(e instanceof SyntaxError)) throw e; } // A stopped wrapper may have left a partial terminal record.
  }
  const { endedAt, statusLine, continueStop, account, routeKey } = status;
  const error = status.isError ? read('out/result.md').slice(0, 4000) : '';
  return { fetch: r.fetch ?? '', tip: r.tip ?? '', last: (statusLine ?? last).slice(0, 200), endRecord: { endedAt, statusLine, continueStop, account, routeKey, error } };
}

const skipsFolder = (fleet, name) => name === 'node_modules' || name === '.git' || name.endsWith('.local') || fleet.skipFolders.includes(name);
// A broken link or a vanished file is passed over: one bad input path once aborted a whole pass.
function walkCopyable(fleet, from, fn) {
  let st; try { st = fs.statSync(from); } catch { return; }
  if (st.isFile()) { if (!SKIP_EXT.has(path.extname(from).toLowerCase()) && st.size <= FILE_MAX) fn(from, st); return; }
  for (const e of fs.readdirSync(from, { withFileTypes: true })) { if (e.isDirectory() && skipsFolder(fleet, e.name)) continue; walkCopyable(fleet, path.join(from, e.name), fn); }
}
function copyTree(fleet, from, to, budget, skipped) {
  let st; try { st = fs.statSync(from); } catch (e) { skipped.push(from + ' (' + e.code + ')'); return 0; }
  if (st.isFile()) {
    if (SKIP_EXT.has(path.extname(from).toLowerCase()) || st.size > FILE_MAX) { skipped.push(from + ' (' + Math.round(st.size / 1024) + ' KB)'); return 0; }
    if (budget.left < st.size) { skipped.push(from + ' (over the unit budget)'); return 0; }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to); budget.left -= st.size; return st.size;
  }
  let n = 0;
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    // A *.local folder is scratch (a test home, keys, logs) and never leaves this machine.
    if (e.isDirectory() && skipsFolder(fleet, e.name)) { skipped.push(path.join(from, e.name) + '/ (folder left out)'); continue; }
    n += copyTree(fleet, path.join(from, e.name), path.join(to, e.name), budget, skipped);
  }
  return n;
}

// The inputs a unit names, staged for its session. inputs/<file> is that file at the root of the unit's repository; any other path is read
// under the inputs root and copied, except a path the inputs root's repository tracks when the unit works in that same repository, since
// that path is already in the session's checkout. A unit in another repository gets the tracked file copied: on 2026-12-02 and 12-03 the
// launcher dropped docs/daedal/frontier/RENAME-CONTRACTS.md, IP-SCOPE.md and PRICING.md from sfxgen, coggs-auto and coggs units without a
// SKIPPED line, and three of them stopped BLOCKED on the missing input. A folder over SHARED_MIN is left for one shared copy per runner.
// { dir, bytes, skipped, shared }.
export async function gatherInputs(fleet, tools, u) {
  const dir = path.join(fleet.inputsDir, u.name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const skipped = [], shared = [], budget = { left: INPUT_MAX };
  const raws = (u.inputs ?? []).map(String);
  const inRoot = path.resolve(fleet.workspace, String(u.repository ?? '')) === path.resolve(fleet.inputsRoot);
  const rels = raws.filter((r) => !/^inputs\//.test(r)).map((r) => r.split(' ')[0].replace(/\/+$/, ''));
  const listed = inRoot && rels.length ? await gitIn(tools.git, fleet.inputsRoot, ['ls-files', '-z', '--', ...rels], tools.env) : { ok: false, out: '' };
  const files = listed.ok ? listed.out.split('\0').filter(Boolean) : [];
  const tracked = (rel) => files.some((f) => f === rel || f.startsWith(rel + '/'));
  let bytes = 0;
  for (const raw of raws) {
    const own = raw.match(/^inputs\/([^\s/\\]+)/);
    if (own) {
      const repo = path.join(fleet.workspace, String(u.repository ?? ''));
      const src = path.join(fs.existsSync(path.join(repo, '.git')) ? repo : fleet.inputsRoot, own[1]);
      if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(dir, own[1])); bytes += fs.statSync(src).size; } else skipped.push(src + ' (not found)');
      continue;
    }
    const rel = raw.split(' ')[0].replace(/\/+$/, '');
    if (tracked(rel)) continue;
    const src = path.join(fleet.inputsRoot, rel);
    if (!fs.existsSync(src)) { skipped.push(rel + ' (not found)'); continue; }
    let size = 0;
    if (fs.statSync(src).isDirectory()) walkCopyable(fleet, src, (_, st) => { size += st.size; });
    if (size > SHARED_MIN) { shared.push(rel); continue; }
    bytes += copyTree(fleet, src, path.join(dir, rel), budget, skipped);
  }
  if (skipped.length) fs.writeFileSync(path.join(dir, 'SKIPPED.txt'), 'Inputs left out (media, archives, files over 8 MB, scratch or skipped folders, or past the 900 MB unit budget); ask whoever queued this unit for one you need:\n' + skipped.join('\n') + '\n');
  if (shared.length) fs.writeFileSync(path.join(dir, 'SHARED.txt'), 'These inputs are one read-only copy per runner, linked here; read them, never write or delete under them:\n' + shared.join('\n') + '\n');
  return { dir, bytes, skipped: skipped.length, shared };
}

// One read-only copy of a large input folder per runner: staged here without the skipped kinds, sent as one archive, unpacked under
// <root>/shared/<path> and stamped with a fingerprint of what was sent, so the next unit that names it reuses it.
export async function ensureShared(fleet, tools, runner, rel) {
  const src = path.join(fleet.inputsRoot, rel);
  let n = 0, bytes = 0, newest = 0;
  walkCopyable(fleet, src, (_, st) => { n += 1; bytes += st.size; newest = Math.max(newest, st.mtimeMs); });
  const stamp = n + '-' + bytes + '-' + Math.round(newest);
  const remote = fleet.root + '/shared/' + rel;
  const have = (await ps(tools, runner.host, 'if (Test-Path ' + q(remote + '/.shared-stamp') + ') { (Get-Content -Raw ' + q(remote + '/.shared-stamp') + ").Trim() } else { 'none' }")).out.trim();
  if (have === stamp) return { remote, copied: false };
  if (!tools.tar) throw new Error('no tar program on this machine to pack ' + rel);
  const flat = rel.replace(/[\\/]/g, '__');
  const stage = path.join(fleet.inputsDir, '_shared', flat);
  fs.rmSync(stage, { recursive: true, force: true });
  const skipped = [];
  copyTree(fleet, src, stage, { left: Infinity }, skipped);
  fs.writeFileSync(path.join(stage, '.shared-stamp'), stamp);
  if (skipped.length) fs.writeFileSync(path.join(stage, 'SKIPPED.txt'), 'Left out of this shared copy (media, archives, files over 8 MB, scratch or skipped folders):\n' + skipped.join('\n') + '\n');
  await ps(tools, runner.host, 'New-Item -ItemType Directory -Force ' + q(fleet.root + '/shared') + ' | Out-Null');
  const tarFile = stage + '.tar';
  try {
    const t = await run({ executable: tools.tar, args: ['-cf', tarFile, '-C', stage, '.'], env: tools.env, timeoutMs: 600_000 });
    if (t.exit !== 0) throw new Error('packing ' + rel + ' failed: ' + t.stderr.text.slice(0, 200));
    const c = await scp(tools, [tarFile, runner.host + ':' + fleet.root + '/shared/' + flat + '.tar']);
    if (!c.ok) throw new Error('sending ' + rel + ' failed: ' + c.err.slice(0, 200));
    const archive = win(fleet.root + '/shared/' + flat + '.tar');
    const x = await ps(tools, runner.host, '$d = ' + q(win(remote)) + "; if (Test-Path $d) { attrib -R ($d + '\\*') /S /D | Out-Null; Remove-Item -LiteralPath $d -Recurse -Force }; New-Item -ItemType Directory -Force $d | Out-Null; tar -xf " + q(archive) + ' -C $d; $e = $LASTEXITCODE; Remove-Item -LiteralPath ' + q(archive) + " -Force; attrib +R ($d + '\\*') /S | Out-Null; if ($e -eq 0 -and (Test-Path ($d + '\\.shared-stamp'))) { 'ok' } else { 'tar exit ' + $e }", 900_000);
    if (!x.out.includes('ok')) throw new Error('unpacking ' + rel + ' on ' + runner.id + ' failed: ' + (x.out + x.err).trim().slice(0, 200));
  } finally {
    fs.rmSync(tarFile, { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { remote, copied: true, bytes };
}

// The runner side as the queue's io: every operation above bound to the programs found once.
export async function runnerIo(env = process.env, home = os.homedir()) {
  const tools = await runnerTools(env);
  return {
    tools,
    readLoads: (fleet, opts) => readLoads(fleet, tools, opts),
    roster: () => localRoster(home),
    sessionStatus: (fleet, runner, name) => sessionStatus(fleet, tools, runner, name),
    doneSessions: (fleet, runner) => doneSessions(fleet, tools, runner),
    fetchEnded: (fleet, runner, name) => fetchEnded(fleet, tools, runner, name),
    gatherInputs: (fleet, unit) => gatherInputs(fleet, tools, unit),
    ensureShared: (fleet, runner, rel) => ensureShared(fleet, tools, runner, rel),
    startSession: (fleet, runner, opts) => startSession(fleet, tools, runner, opts),
    git: async (dir, args) => (await gitIn(tools.git, dir, args, env)).out,
    // The runner is read over the ssh the fetch line names; the push to the repository's remote uses this machine's own git setup.
    carry: (fleet, runner, opts) => carrySession({ git: tools.git, env, sourceEnv: { ...env, GIT_SSH_COMMAND: '"' + tools.ssh.replaceAll('\\', '/') + '" -o BatchMode=yes -o ConnectTimeout=15' }, source: runner.host + ':' + sessionWork(fleet.root, opts.name), ...opts }),
  };
}
