// agenv run --queue: starts queued units on the runners whenever a session slot is free there, and keeps the queue's state. A pass reads
// every runner's load over SSH, notices the units that ended and brings their results home, picks in queue order every unit that fits a
// free slot, then starts the picks a few seconds apart; --watch runs a pass again one minute after each pass ends, so a slot an ended
// unit freed pulls the next unit within about a minute. The decisions are the plain functions below (a test calls each one); the runner
// side of a session is session.mjs, the model a unit gets is model-pick.mjs. --shadow runs the same pass and launches, writes and
// fetches nothing, so a new dispatcher can be compared with the one it replaces before it takes over.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isVisual, liveModels, modelSettings, pick as pickModel } from './model-pick.mjs';
import { claudeAdmission, poolDepleted } from './claude-budget.mjs';
import { run } from '../runtime.mjs';
import { appendCandidates, requestCandidates } from './queue-autofill.mjs';

// One minute between the end of a pass and the next: a pass reads the runners over SSH in a few seconds, and a free slot is filled within
// about a minute of the unit before it ending.
export const WATCH_GAP_MS = 60_000;
const WATCH_CHECK_EVERY = 5;
// With a minute between watch passes, five observations give a short handoff a few minutes to settle but surface a hold long before
// it can go unnoticed for hours. A dispatch check usage error is actionable on its first observation.
const WAIT_ALERT_PASSES = 5;
// Launches picked in one pass start this far apart, so their runner-side steps (push, clone, copy) do not all land at once.
const STAGGER_MS = 3000;
// Sessions that ended before their carry ran (or before carrying existed) are carried a few a pass, so a backlog cannot hold one.
const CARRY_BACKLOG = 4;
// A unit cut this many times is held rather than started again; --release starts it once more.
const CUT_RETRIES = 3;
// Results a pass brings home that nobody fetched: at most three a pass, since one fetch over a busy runner's SSH took 10 to 60 seconds
// and the pass must still start the next units within minutes.
const SWEEP_MAX = 3;

const stamp = () => new Date().toLocaleString('sv-SE');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);
// The priority classes a runner's sessions may start at; a busy person's machine keeps its own work ahead of the sessions.
export const PRIORITIES = ['Idle', 'BelowNormal', 'Normal', 'AboveNormal'];

// A runner's limits, from its row in the person's register of machines when the settings name one (the row whose host is the runner's
// machine name), else from its entry in the settings: sessionCap, reserveFreeGB, sessionPriority and avoidVisual in the register; cap,
// minFreeGB, priority and avoidVisual in the settings. The register wins, since it is where a machine's limits are recorded with their
// reason, and it is read again at every pass.
export function runnerLimits(runner, row, defaults) {
  const pick = (fromRow, fromSettings, fallback) => fromRow ?? fromSettings ?? fallback;
  const limits = {
    cap: pick(row?.sessionCap, runner.cap, defaults.cap),
    minFreeGB: pick(row?.reserveFreeGB, runner.minFreeGB, defaults.minFreeGB),
    priority: pick(row?.sessionPriority, runner.priority, null),
    avoidVisual: pick(row?.avoidVisual, runner.avoidVisual, false) === true,
  };
  if (!(Number.isInteger(limits.cap) && limits.cap >= 0)) throw new Error('runner ' + runner.id + ': a session cap is a whole number, got ' + limits.cap);
  if (!(typeof limits.minFreeGB === 'number' && limits.minFreeGB >= 0)) throw new Error('runner ' + runner.id + ': a free memory floor is a number of GB, got ' + limits.minFreeGB);
  if (limits.priority !== null && !PRIORITIES.includes(limits.priority)) throw new Error('runner ' + runner.id + ': a priority is one of ' + PRIORITIES.join(', ') + ', got ' + limits.priority);
  return limits;
}

// The leader is the person's own machine, the one that runs this queue: no unit starts there. On 2026-12-04 the founder's laptop froze in a
// game while about 80 agent node and chrome processes ran on it at 60-100% CPU (leader 04:4x). A machine is the leader when its register
// row's role, or its runner entry's role in the settings, says leader.
export const LEADER_ROLE = /\bleader\b/i;
// An ssh host that is this machine itself.
const LOCAL_HOSTS = new Set(['local', 'localhost', '127.0.0.1']);
const same = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
// A machine name as a word of a note: not a part of a longer name.
const namesWord = (text, name) => new RegExp('(?<![\\w-])' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-])', 'i').test(String(text ?? ''));

// Why a runner is the leader, or null: its register row's role or its settings role says leader, its machine or its ssh host is a leader
// the register names (a row's host is what agenv machine register --host was given), or it is this machine (its ssh host is localhost,
// or its machine is this machine's name) while this machine is the leader.
export function leaderOf(runner, row, { leaders = [], hostname = os.hostname() } = {}) {
  const machine = runner.machine ?? runner.id;
  if (LEADER_ROLE.test(String(row?.role ?? ''))) return 'its register row ' + (row.id ?? machine) + ' has role ' + JSON.stringify(row.role);
  if (LEADER_ROLE.test(String(runner.role ?? ''))) return 'its settings role is ' + JSON.stringify(runner.role);
  if (leaders.some((n) => same(n, machine))) return 'its machine ' + machine + ' is the leader in the register';
  if (leaders.some((n) => same(n, runner.host))) return 'its ssh host ' + runner.host + ' is the leader in the register';
  const local = LOCAL_HOSTS.has(String(runner.host).toLowerCase()) || same(machine, hostname);
  if (local && leaders.some((n) => same(n, hostname))) return 'it is this machine (' + hostname + '), the leader in the register';
  return null;
}

function registerRows(file) {
  if (!file) return [];
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).machines ?? []; } catch (e) { throw new Error('The register of machines ' + file + ' could not be read (' + (e.code ?? e.message) + ').'); }
}

// The fleet settings, from the person's own file: their runners, the folders on this machine and on the runners, the model routes and
// what every launched prompt carries. Everything a household or company would recognise lives there, never in this code.
export function readFleet(file, { queueFile, home = os.homedir(), hostname = os.hostname() } = {}) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error('The fleet settings ' + file + ' could not be read (' + (e.code ?? e.message) + '). Its shape is in docs/MACHINES.md.'); }
  const need = (ok, what) => { if (!ok) throw new Error('The fleet settings ' + file + ' need ' + what + '. Its shape is in docs/MACHINES.md.'); };
  need(Array.isArray(raw.runners) && raw.runners.length && raw.runners.every((r) => /^[\w.-]+$/.test(r?.id ?? '') && /^[\w][\w@.-]*$/.test(r?.host ?? '')), 'runners, each with an id and an ssh host');
  need(typeof raw.runnerRoot === 'string' && raw.runnerRoot, 'runnerRoot, the folder on each runner that holds sessions');
  need(typeof raw.workspace === 'string' && raw.workspace, 'workspace, the folder on this machine that holds repository checkouts by name');
  need(typeof raw.agentCli === 'string' && raw.agentCli, 'agentCli, the agent CLI on the runners');
  need(typeof raw.routes?.claude === 'string', 'routes.claude, the model route a runner session reaches');
  const isCommand = (c) => Array.isArray(c) && c.length && c.every((a) => typeof a === 'string') && (c[0] === 'node' || path.isAbsolute(c[0]));
  need(raw.preflight === undefined || isCommand(raw.preflight?.command), 'preflight.command, a list of arguments whose first is node or an absolute program');
  need(raw.preflight?.also === undefined || (Array.isArray(raw.preflight.also) && raw.preflight.also.every(isCommand)), 'preflight.also, a list of further checks, each a list of arguments whose first is node or an absolute program');
  need(raw.autofill === undefined || isCommand(raw.autofill?.command), 'autofill.command, a list of arguments whose first is node or an absolute program');
  const isPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;
  // A relay puts a key in, so its proxy is on this machine and the key never crosses a network.
  need(raw.relays === undefined || (Array.isArray(raw.relays) && raw.relays.every((r) => isPort(r?.port) && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(r.upstream ?? '') && (r.key === undefined || r.key === 'cli-proxy-api'))), 'relays, each with a port, an upstream http address on this machine and key cli-proxy-api or none');
  need(raw.tunnels === undefined || (Array.isArray(raw.tunnels) && raw.tunnels.every((t) => raw.runners.some((r) => r.id === t?.runner) && isPort(t.remote) && isPort(t.local))), 'tunnels, each naming a runner of the list, its port there (remote) and the relay port here (local)');
  const dir = path.dirname(path.resolve(queueFile ?? file));
  const here = path.dirname(path.resolve(file));
  const homed = (p) => p.replace(/^~(?=[\\/]|$)/, home);
  const root = raw.runnerRoot.replaceAll('\\', '/').replace(/\/$/, '');
  const defaults = { cap: raw.cap ?? 6, minFreeGB: raw.minFreeGB ?? 3 };
  const register = raw.register ? raw.register.replace(/^~(?=[\\/]|$)/, home) : null;
  const rows = registerRows(register);
  const rowOf = (machine) => rows.find((row) => String(row.host ?? '').toLowerCase() === String(machine).toLowerCase());
  // The leader's machine names: each register row whose role says leader (a row registered with --host local is this machine), and each
  // runner whose settings role does. The word leader itself is no machine name, since a start note says "not on the leader" of any unit.
  const leaders = [...new Set([...rows.filter((row) => LEADER_ROLE.test(String(row.role ?? ''))).map((row) => (LOCAL_HOSTS.has(String(row.host ?? '').toLowerCase()) ? hostname : row.host)), ...raw.runners.filter((r) => LEADER_ROLE.test(String(r.role ?? ''))).map((r) => r.machine ?? r.id)].filter((n) => n && !LEADER_ROLE.test(String(n))).map(String))];
  const runners = raw.runners.map((r) => {
    const leader = leaderOf(r, rowOf(r.machine ?? r.id), { leaders, hostname });
    // A leader runner has no session slot, so no pass and no --runner auto picks it.
    return { id: r.id, host: r.host, machine: r.machine ?? r.id, gpu: r.gpu === true, drain: Boolean(r.drain), ...runnerLimits(r, rowOf(r.machine ?? r.id), defaults), ...(leader ? { cap: 0, leader } : { leader: null }) };
  });
  return {
    runners,
    leaders,
    root,
    ...defaults,
    register,
    workspace: raw.workspace,
    inputsRoot: raw.inputsRoot ?? raw.workspace,
    state: raw.state ?? path.join(dir, 'queue-state.json'),
    log: raw.log ?? path.join(dir, 'queue-launch.log'),
    alertFile: raw.alertFile ?? path.join(path.dirname(raw.state ?? path.join(dir, 'queue-state.json')), 'queue-alerts.md'),
    sweep: { hours: raw.sweep?.hours ?? 24, skip: (raw.sweep?.skip ?? []).map((p) => new RegExp(p)) },
    inputsDir: raw.inputsDir ?? path.join(dir, 'session-inputs'),
    promptsDir: raw.promptsDir ?? path.join(dir, 'launched-prompts'),
    resultsDir: raw.resultsDir ?? path.join(dir, 'sessions'),
    agentCli: /^[A-Za-z]:[\\/]/.test(raw.agentCli) ? raw.agentCli.replaceAll('\\', '/') : root + '/' + raw.agentCli.replaceAll('\\', '/'),
    cliVersion: raw.cliVersion ?? null,
    runnerNode: raw.runnerNode ?? 'C:/Program Files/nodejs/node.exe',
    routes: raw.routes,
    token: raw.routeToken ?? 'relay',
    sessionEnv: raw.sessionEnv ?? {},
    sessionPath: raw.sessionPath ?? [],
    sessionPrompts: raw.sessionPrompts ?? {},
    promptNotes: raw.promptNotes ?? [],
    promptReplace: raw.promptReplace ?? [],
    skipFolders: raw.skipFolders ?? [],
    preflight: raw.preflight ?? null,
    autofill: raw.autofill ?? null,
    models: modelSettings(raw.models ?? {}, home),
    relays: (raw.relays ?? []).map((r) => ({ port: r.port, upstream: r.upstream, key: r.key ?? null, logDir: r.logDir ? homed(r.logDir) : path.join(here, 'relay-logs', String(r.port)) })),
    tunnels: (raw.tunnels ?? []).map((t) => ({ runner: t.runner, host: raw.runners.find((r) => r.id === t.runner).host, remote: t.remote, local: t.local })),
    routesLog: raw.routesLog ? homed(raw.routesLog) : path.join(here, 'routes.log'),
  };
}

// A unit's touched files as comparable prefixes: "dir/name*" and "dir/name" both become "dir/name"; a prose entry keeps its first word
// when that word is a path (it holds a slash, as a folder, a route or a screen path does, or is a file name or a glob), since a word
// such as "the" is no surface.
const isPath = (word) => word.includes('/') || /\.[A-Za-z0-9]+\*?$/.test(word) || word.endsWith('*');
export const touched = (u) => (u.files ?? []).map((f) => String(f).split(' ')[0].replace(/,$/, '')).filter(isPath).map((w) => w.replace(/\*.*$/, '')).filter(Boolean);
export const isBatch = (u) => (u.files ?? []).some((f) => /\(batch;/.test(f));
// The entry a unit serves, without the cut notes a pass appended to its ledgerEntry (cutNote), so a cut and retried unit still serves
// the same entry for one-entry-one-dispatch and the dispatch check.
export const ledgerKey = (u) => String(u.ledgerEntry ?? '').replace(/;\s*cut: [\s\S]*$/, '').trim();
export const ledgerFile = (u) => (ledgerKey(u).match(/TODO[A-Za-z0-9._-]*\.local\.md/) ?? [null])[0];

// Unlike touched(), sharing an entry requires an explicit non-repository scope, not just no recognized file prefix.
const mayShareEntry = (u) => u.parallelSafe === true && Array.isArray(u.files) && u.files.every((f) => {
  const output = String(f).trim().replaceAll('\\', '/').match(/^(?:\.\.?\/)?out\/(.*)$/);
  return output && !output[1].split('/').includes('..');
});

// Two units collide when they could edit the same files of one repository. Units marked parallelSafe on both sides work disjoint rows
// and write their own records. Two batch units collide only when they work the same ledger file, or either names none: with every two
// batches of a repository counted as colliding, 55 units once waited behind three running batches while four slots sat free.
export function overlaps(a, b) {
  if (a.repository !== b.repository) return false;
  if (a.parallelSafe && b.parallelSafe) return false;
  if (isBatch(a) && isBatch(b)) return !ledgerFile(a) || !ledgerFile(b) || ledgerFile(a) === ledgerFile(b);
  const ta = touched(a), tb = touched(b);
  return ta.some((x) => !x.startsWith('out/') && tb.some((y) => !y.startsWith('out/') && (x.startsWith(y) || y.startsWith(x))));
}

// A unit the queue keeps for the person's own machine (its class is leader, or it starts in the leader lane) never goes to a runner, and
// the queue never starts it on the leader either: it stays unlaunched for the person.
export const forRunners = (u) => u.machineClass !== 'leader' && !/leader lane/.test(u.startNow ?? '');

// Why a unit's placement resolves to the leader, or null: --place names a leader runner, or its class or start note names a leader's
// machine or a leader runner. Such a unit is refused, never moved to another runner, since whoever wrote the name meant that machine.
export function leaderPlacement(u, runners, place = {}, leaders = []) {
  const placed = runners.find((r) => r.id === place[u.id]);
  if (placed?.leader) return '--place names ' + placed.id + ', the leader (' + placed.leader + ')';
  const names = [...new Set([...leaders, ...runners.filter((r) => r.leader).flatMap((r) => [r.id, r.machine])])].filter((n) => n && !LEADER_ROLE.test(String(n)));
  for (const [field, what] of [['machineClass', 'its machineClass'], ['startNow', 'its start note']]) {
    const hit = names.find((n) => namesWord(u[field], n));
    if (hit) return what + ' names ' + hit + ', the leader';
  }
  return null;
}

// The status line session.mjs gives when ssh never reached the runner (exit 255): the session's state is unknown, never "no session".
export const UNREACHABLE = '(runner unreachable';

// A retried unit runs under <name>-r<n>, since a runner refuses a second session of one name.
export const runNameOf = (u, state) => u.name + (state.retry?.[u.id] ? '-r' + state.retry[u.id] : '');

// --skip and --hold add to the lists the state keeps for later passes, --release takes from the hold list, and --retry counts a retry and
// forgets the launch so the unit is picked again.
export function applyOptions(state, { skip = [], hold = [], release = [], retry = [] } = {}) {
  state.launched ??= {};
  state.retry ??= {};
  for (const id of retry) { state.retry[id] = (state.retry[id] ?? 0) + 1; delete state.launched[id]; }
  if (skip.length) state.skip = [...new Set([...(state.skip ?? []), ...skip])];
  if (hold.length) state.hold = [...new Set([...(state.hold ?? []), ...hold])];
  if (release.length) state.hold = (state.hold ?? []).filter((x) => !release.includes(x));
  return state;
}

// The skills this machine has, by name, and the namespaces a prompt writes before them (a linked checkout's plugin name, a Codex plugin's
// folder), so a word that only looks like a skill (node:test, C:/...) is never demanded of a runner.
export function localRoster(home = os.homedir()) {
  const names = new Set(), spaces = new Set();
  const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => e.name); } catch { return []; } };
  const pluginOf = (dir) => { for (let d = dir; d !== path.dirname(d); d = path.dirname(d)) { const f = path.join(d, '.claude-plugin', 'plugin.json'); if (fs.existsSync(f)) { try { return JSON.parse(fs.readFileSync(f, 'utf8')).name; } catch { return null; } } } return null; };
  const skills = path.join(home, '.agents', 'skills');
  for (const n of dirs(skills)) if (fs.existsSync(path.join(skills, n, 'SKILL.md'))) { names.add(n); try { const ns = pluginOf(fs.realpathSync(path.join(skills, n))); if (ns) spaces.add(ns); } catch {} }
  const cache = path.join(home, '.codex', 'plugins', 'cache');
  for (const market of dirs(cache)) for (const plugin of dirs(path.join(cache, market))) for (const version of dirs(path.join(cache, market, plugin))) {
    for (const n of dirs(path.join(cache, market, plugin, version, 'skills'))) if (fs.existsSync(path.join(cache, market, plugin, version, 'skills', n, 'SKILL.md'))) { names.add(n); spaces.add(plugin); }
  }
  return { names, spaces };
}

// The founder's own words in a unit's brief (its "## \uB300\uD45C\uB2D8 \uC6D0\uBB38" section, up to the next level-two heading): a skill he
// names there is his request, not a step the unit runs (2026-12-04: his quoted $ast-grep and omo:ulw-execute held skill-shape-modules-1204
// off every runner).
const FOUNDER_WORDS = /^## \uB300\uD45C\uB2D8 \uC6D0\uBB38[^\n]*\n[\s\S]*?(?=^## |(?![\s\S]))/gm;

// The skills a prompt names, as $name or namespace:name, among those this machine has, outside the founder's quoted words.
export function namedSkills(text, roster) {
  const own = text.replace(FOUNDER_WORDS, '');
  const out = new Set();
  for (const m of own.matchAll(/(?<![\w./\\-])\$?([A-Za-z][\w-]*):([a-z0-9][a-z0-9-]*)/g)) if (roster.spaces.has(m[1]) && roster.names.has(m[2])) out.add(m[2]);
  for (const m of own.matchAll(/\$([a-z0-9][a-z0-9-]*)(?![\w:-])/g)) if (roster.names.has(m[1])) out.add(m[1]);
  return [...out];
}

const acceptsQueueUnits = (r) => !r.leader && !r.drain;

function freeSlots({ runners, loads, cap, minFreeGB, capOverride }) {
  return Object.fromEntries(runners.map((r) => [r.id, acceptsQueueUnits(r) && loads[r.id] && loads[r.id].freeGB >= (r.minFreeGB ?? minFreeGB) ? Math.max(0, (capOverride ?? r.cap ?? cap) - loads[r.id].running) : 0]));
}

// The runners a unit may start on, best first: the one --place names; the GPU runners for a unit whose class asks for a GPU or names a GPU
// runner; the runner its start note names while that one has a free slot; else every runner, most free slots first. A runner that avoids
// visual work (a person plays or draws on it) takes no visual and no GPU unit, unless --place names it.
export function candidatesFor(u, runners, free, place = {}) {
  const eligible = runners.filter(acceptsQueueUnits);
  if (place[u.id]) return eligible.some((r) => r.id === place[u.id]) ? [place[u.id]] : [];
  const cls = u.machineClass ?? '';
  const gpuUnit = /GPU/.test(cls) || runners.some((r) => r.gpu && cls.includes(r.id));
  const open = eligible.filter((r) => !(r.avoidVisual && (gpuUnit || isVisual(u))));
  if (gpuUnit) return open.filter((r) => r.gpu).map((r) => r.id);
  const named = open.find((r) => (u.startNow ?? '').includes(r.machine));
  if (named && free[named.id] > 0) return [named.id];
  return open.map((r) => r.id).sort((a, b) => free[b] - free[a]);
}

// The units of one pass, in queue order. Each unit that is not started, skipped or held, belongs to a runner, has a checkout and collides
// with no running or picked unit takes the first candidate runner with a free slot whose sessions can load every skill its prompt names.
// Skill preflight: a runner lacking a named skill does not take the unit, since a session there would follow only the prompt's paraphrase
// of the skill. Every unit starts from the base the queue pins (commitOf): origin/main for @origin/main, the named commit otherwise, so a
// relaunch pinned to its cut session's work starts on that work (leader, 2026-12-02 23:2x). Returns the picks, the free slots left, the skill holds and the units with no checkout, and the lines
// to log in order. A runner's own cap and free memory floor count, and --cap (capOverride) replaces every runner's cap for the pass.
// A ledger entry has one live dispatch unless the candidate and every running or picked peer on that entry may share it.
// preflightOf, when the settings name a dispatch check, runs for a unit that has a runner, before it takes the slot: a unit it holds
// keeps the slot free for the next unit, and its reason is logged once. A batch whose files name no path gives the check no surface to
// compare, so it is passed over with a log line and the batch rule of overlaps decides what runs beside it (leader, 2026-12-02).
export async function chooseUnits({ units, state, runners, loads, cap, minFreeGB, capOverride = null, only = null, place = {}, running = [], hasCheckout, commitOf, wantsOf, preflightOf = null, modelOf = null, leaders = [] }) {
  const byId = Object.fromEntries(units.map((u) => [u.id, u]));
  // A leader or draining runner has no free slot, whatever --cap says.
  const free = freeSlots({ runners, loads, cap, minFreeGB, capOverride });
  const picks = [], notes = [], waits = new Map();
  const skillHeld = { ...(state.skillHeld ?? {}) }, preflightHeld = { ...(state.preflightHeld ?? {}) }, leaderRefused = { ...(state.leaderRefused ?? {}) };
  const noCheckout = [], previousNoCheckout = new Set(state.noCheckout ?? []);
  for (const u of units) {
    if (only && !only.includes(u.id)) continue;
    if (state.launched[u.id] || (state.skip ?? []).includes(u.id) || (state.hold ?? []).includes(u.id)) continue;
    if (!forRunners(u)) continue;
    // A unit whose placement resolves to the leader is refused with one log line, and stays waiting until its placement changes.
    const toLeader = leaderPlacement(u, runners, place, leaders);
    if (toLeader) {
      if (leaderRefused[u.id] !== toLeader) notes.push('launch REFUSED ' + u.id + ': ' + toLeader + '; the queue starts no unit on the leader');
      leaderRefused[u.id] = toLeader;
      continue;
    }
    delete leaderRefused[u.id];
    const [repo, ref] = String(u.base).split('@');
    if (!hasCheckout(repo)) {
      if (!previousNoCheckout.has(u.id)) notes.push('skip ' + u.id + ': repository ' + repo + ' has no checkout in the workspace');
      noCheckout.push(u.id);
      continue;
    }
    const live = [...running, ...picks.map((p) => p.unit.id)].map((id) => byId[id]).filter(Boolean);
    if (live.some((x) => overlaps(x, u))) continue;
    const entry = ledgerKey(u);
    const sharesEntry = entry && mayShareEntry(u);
    const serving = entry && live.find((x) => ledgerKey(x) === entry && !(sharesEntry && mayShareEntry(x)));
    if (serving) {
      waits.set(u.id, { reason: 'ledger entry already served by ' + serving.id });
      continue;
    }
    const candidates = candidatesFor(u, runners, free, place);
    const wants = wantsOf(u);
    const lacks = (id) => (loads[id]?.skills ? wants.filter((n) => !loads[id].skills.has(n)) : wants);
    const runner = candidates.find((id) => free[id] > 0 && !lacks(id).length);
    if (!runner) {
      const short = candidates.filter((id) => free[id] > 0 && lacks(id).length);
      if (short.length) {
        const why = short.map((id) => id + ' lacks ' + lacks(id).join(',')).join('; ');
        if (skillHeld[u.id] !== why) notes.push('skill preflight held ' + u.id + ': ' + why);
        skillHeld[u.id] = why;
        waits.set(u.id, { reason: 'skill preflight: ' + why });
      }
      continue;
    }
    delete skillHeld[u.id];
    let block = null;
    if (preflightOf && isBatch(u) && !touched(u).length) notes.push('dispatch check passed over ' + u.id + ': a batch whose files name no path, so the batch rule decides what runs beside it');
    else if (preflightOf) {
      const check = await preflightOf(u);
      if (!check.ok) {
        if (preflightHeld[u.id] !== check.why) notes.push('dispatch check held ' + u.id + ': ' + check.why);
        preflightHeld[u.id] = check.why;
        const fault = check.exit === 2;
        waits.set(u.id, { reason: (fault ? 'queue row fault (dispatch check usage error): ' : 'dispatch check: ') + check.why, fault });
        continue;
      }
      delete preflightHeld[u.id];
      block = check.block ?? null;
    }
    const sha = await commitOf(repo, ref);
    if (!sha) { notes.push('launch REFUSED ' + u.id + ': its base ' + u.base + ' resolves to no commit in ' + repo + ', even after fetching origin and the commit by its id; fix the base or retry the unit'); continue; }
    const chosen = modelOf?.(u);
    if (chosen?.held) { notes.push('launch HELD ' + u.id + ': ' + chosen.basis + '; ' + chosen.why); continue; }
    picks.push({ unit: u, runner, repo, sha, block, ...(chosen ? { chosen } : {}) });
    free[runner] -= 1;
  }
  return { picks, free, skillHeld, preflightHeld, noCheckout, leaderRefused, notes, waits };
}

// The person's dispatch check (preflight.command in the settings), run for one unit about to start, then each further check in
// preflight.also once it passes. Exit 0 lets it start, and the first block a JSON answer carries joins the prompt; any other exit holds
// it, with the faults the answer names or what it printed. Placeholders: {ledgerEntry}, {repository}, {workspace}, {files} (the unit's
// paths joined by ", "), {prompt} (the unit's prompt file), {id} and {name}. An argument that is only a placeholder with no value is left
// out with the flag before it, so a unit naming no path runs the check without that flag.
export async function runPreflight(fleet, u, home = os.homedir()) {
  const values = { ledgerEntry: ledgerKey(u), repository: String(u.repository ?? ''), workspace: fleet.workspace, files: touched(u).join(', '), prompt: u.prompt ? path.resolve(fleet.inputsRoot ?? fleet.workspace, u.prompt) : '', id: u.id, name: u.name };
  let block = null;
  for (const command of [fleet.preflight.command, ...(fleet.preflight.also ?? [])]) {
    const r = await runCheck(command, values, home);
    if (!r.ok) return r;
    block ??= r.block;
  }
  return { ok: true, block };
}

async function runCheck(command, values, home) {
  const args = [];
  for (const a of command) {
    const only = /^\{(\w+)\}$/.exec(a);
    if (only && !values[only[1]]) { if (args.at(-1)?.startsWith('--')) args.pop(); continue; }
    args.push(a.replace(/\{(\w+)\}/g, (m, k) => values[k] ?? m).replace(/^~(?=[\\/])/, home));
  }
  const [program, ...rest] = args;
  const r = await run({ executable: program === 'node' ? process.execPath : program, args: rest, timeoutMs: 60_000 });
  let answer = null;
  try { answer = JSON.parse(r.stdout.text); } catch {}
  if (r.exit === 0) return { ok: true, block: answer?.block ?? null };
  const said = Array.isArray(answer?.faults) && answer.faults.length ? answer.faults.join('; ') : r.stderr.text.trim() || r.stdout.text.trim() || (r.timedOut ? 'no answer in 60 s' : 'no output');
  return { ok: false, exit: r.exit, why: 'exit ' + (r.exit ?? r.error) + ', ' + said.replace(/\s+/g, ' ').slice(0, 400) };
}

// The units still waiting for a runner: not started, skipped, held, kept for the person's machine or without a checkout.
export const waitingUnits = (units, state) => units.filter((u) => !state.launched[u.id] && !(state.skip ?? []).includes(u.id) && !(state.hold ?? []).includes(u.id) && forRunners(u) && !(state.noCheckout ?? []).includes(u.id));

// For each runner, how many waiting units could start there once it had a free slot: placement allows it, its sessions have the named
// skills, and no running unit collides with the unit. A board that shows a runner's free slots reads this beside them.
export function runnableBy(waiting, { runners, loads, running, units, place = {}, wantsOf }) {
  const byId = Object.fromEntries(units.map((u) => [u.id, u]));
  const live = running.map((id) => byId[id]).filter(Boolean);
  const anywhere = Object.fromEntries(runners.map((r) => [r.id, 1]));
  const counts = Object.fromEntries(runners.map((r) => [r.id, 0]));
  for (const u of waiting) {
    if (live.some((x) => overlaps(x, u))) continue;
    const wants = wantsOf(u);
    for (const id of candidatesFor(u, runners, anywhere, place)) if (!loads[id]?.skills || wants.every((n) => loads[id].skills.has(n))) counts[id] += 1;
  }
  return counts;
}

// The prompt a session gets: a retry's branch follows its run name, the person's replacements apply, and their notes are appended.
export function promptText(text, { unit, runName, notes = [], replace = [] }) {
  let t = runName !== unit.name ? text.split('fleet/' + unit.name).join('fleet/' + runName) : text;
  for (const [from, to] of replace) t = t.replace(from, to);
  if (notes.length) t += '\n' + notes.join('\n') + '\n';
  return t;
}

// Why an ended session counts as cut, from its status line (session.mjs statusScript), or null for a clean exit 0: its time limit, a
// non-zero or missing exit, or a wrapper that stopped without writing DONE.
export function cutReason(endStatus) {
  const s = String(endStatus ?? '');
  if (/\bdone exit [^,]*, time limit\b/.test(s)) return 'the time limit';
  const exit = /\bdone exit (-?\d*)/.exec(s);
  if (!exit) return 'it stopped without DONE';
  return exit[1] === '0' ? null : exit[1] ? 'exit ' + exit[1] : 'no exit code';
}

// The note a cut session's ledger line gets: where its work checkout is, its last commit, and where the carry put it.
export function cutNote({ machine, root, name, carry }) {
  const where = carry?.ok ? (carry.to.startsWith('refs/') ? 'carried to ' : 'on ') + carry.to : 'not carried: ' + String(carry?.error ?? 'no carry ran').replace(/\s+/g, ' ').slice(0, 160);
  return 'cut: ' + machine + ' ' + root + '/sessions/' + name + '/work, ' + (carry?.sha ? carry.sha.slice(0, 12) : 'no commit read') + ' (' + where + ')';
}

// Appends a note to one unit's ledgerEntry in the queue file, read again just before so an edit made since the pass read it is kept, and
// written whole through a rename with the file's own indentation. Returns the new entry, or null when the queue no longer has the unit.
export function markLedger(queueFile, id, note) {
  const raw = fs.readFileSync(queueFile, 'utf8');
  const data = JSON.parse(raw);
  const u = (data.units ?? []).find((x) => x.id === id);
  if (!u) return null;
  u.ledgerEntry = (String(u.ledgerEntry ?? '').trim() ? String(u.ledgerEntry).trimEnd() + '; ' : '') + note;
  const indent = (/^\{\r?\n([ \t]+)/.exec(raw) ?? [, ''])[1];
  const tmp = queueFile + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, indent) + '\n');
  fs.renameSync(tmp, queueFile);
  return u.ledgerEntry;
}

function loadState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return { launched: {}, skip: [], hold: [] }; throw new Error('The queue state ' + file + ' could not be read: ' + e.message); }
}
function saveState(file, state) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1) + '\n');
  fs.renameSync(tmp, file);
}

// The lists a person changes while the watcher runs, by editing the state file between passes. A pass works on the copy it read at its
// start, so an edit made while it ran was written over at its next save: on 2026-12-04 09:33 a pass that had read the state before six
// units were held launched them and saved the state without their holds. A save takes the additions and removals made on disk since the
// pass last read or wrote the lists (base), and a launch reads the lists on disk once more just before it starts its session.
const PERSON_LISTS = ['hold', 'skip'];
const listsOf = (state) => Object.fromEntries(PERSON_LISTS.map((k) => [k, new Set(state[k] ?? [])]));
function mergePersonLists(st, disk, base) {
  for (const k of PERSON_LISTS) {
    const now = new Set(disk[k] ?? []);
    const added = [...now].filter((x) => !base[k].has(x));
    const removed = new Set([...base[k]].filter((x) => !now.has(x)));
    st[k] = [...new Set([...(st[k] ?? []), ...added])].filter((x) => !removed.has(x));
    base[k] = new Set(st[k]);
  }
}

// Count only blocks observed in this pass. If a reported row is still queued but the block was not observed (for example it was held
// by the operator), reset its streak but keep the last reason until the row starts, is skipped, or is removed.
function countWaits(units, st, observed) {
  const waits = new Map();
  const skipped = new Set(st.skip ?? []);
  for (const { id } of units) {
    if (st.launched[id] || skipped.has(id)) continue;
    const prior = st.waits?.[id];
    const wait = observed.get(id);
    if (wait) {
      const passes = (prior?.passes ?? 0) + 1;
      waits.set(id, { passes, reason: wait.reason, alerted: Boolean(prior?.alerted || wait.fault || passes >= WAIT_ALERT_PASSES) });
    } else if (prior?.alerted) waits.set(id, { ...prior, passes: 0 });
  }
  return Object.fromEntries(waits);
}

// Only replace the live wait rows; swept results and any other alert-file content stay as written.
const WAIT_ALERT_PREFIX = '- Queue wait ';
function writeWaitAlerts(file, alerts) {
  let before = '';
  try { before = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  let text = before.match(/[^\n]*\n|[^\n]+$/g)?.filter((line) => !line.startsWith(WAIT_ALERT_PREFIX)).join('') ?? '';
  if (alerts.length && text && !text.endsWith('\n')) text += '\n';
  for (const [id, { passes, reason }] of alerts) {
    const count = passes ? passes + ' consecutive pass' + (passes === 1 ? '' : 'es') : 'not observed this pass; last reason';
    text += WAIT_ALERT_PREFIX + (id + ' (' + count + '): ' + reason).replace(/\s+/g, ' ') + '\n';
  }
  if (text === before) return;
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

// One pass. io is the runner side (session.mjs) and git; a test passes its own. Returns what the pass did, or in shadow mode what it would.
export async function fillPass({ fleet, queueFile, home = os.homedir(), options = {}, shadow = false, autofill = false, io, onLine = () => {}, staleCheck }) {
  const say = (s) => { const line = stamp() + ' ' + (shadow ? 'shadow ' : '') + s; if (!shadow) fs.appendFileSync(fleet.log, line + '\n'); onLine(line); };
  const readUnits = () => JSON.parse(fs.readFileSync(queueFile, 'utf8')).units;
  const initialUnits = readUnits();
  const loaded = loadState(fleet.state);
  const base = listsOf(loaded);
  const st = applyOptions(loaded, { skip: list(options.skip), hold: list(options.hold), release: list(options.release), retry: list(options.retry) });
  const save = () => { if (shadow) return; mergePersonLists(st, loadState(fleet.state), base); saveState(fleet.state, st); };
  const unitOf = Object.fromEntries(initialUnits.map((u) => [u.id, u]));
  const runnerOf = (id) => fleet.runners.find((r) => r.id === id);
  const place = Object.fromEntries(list(options.place).map((x) => x.split('=')));
  for (const [id, runner] of Object.entries(place)) if (!runnerOf(runner)) throw new Error('--place ' + id + '=' + runner + ': no runner ' + runner + ' in the fleet settings');
  const pins = Object.fromEntries(list(options.effort).map((x) => x.split('=')));
  const capOverride = options.cap ? Number(options.cap) : null;
  const loads = await io.readLoads(fleet, { lower: !shadow });
  for (const r of fleet.runners) if (loads[r.id]?.lowered) say('priority ' + r.priority + ': ' + loads[r.id].lowered + ' process(es) on ' + r.id + ' were at Normal and are lowered');
  const roster = io.roster();
  const wantsOf = (u) => { try { return namedSkills(fs.readFileSync(path.resolve(fleet.inputsRoot, u.prompt), 'utf8'), roster); } catch { return []; } };

  const hasCheckout = (repo) => /^[A-Za-z0-9._-]+$/.test(repo) && fs.existsSync(path.join(fleet.workspace, repo, '.git'));
  // Each repository's origin refs are fetched once a pass, for the carries and the picks alike.
  const originFetch = new Map();
  const fetchOrigin = (repo) => { if (!originFetch.has(repo)) originFetch.set(repo, io.git(path.join(fleet.workspace, repo), ['fetch', '-q', 'origin'])); return originFetch.get(repo); };

  // Carry (carry.mjs): a session's head that no origin branch holds goes to refs/rescue/<name> on its repository's remote, pushed from
  // here, and the state keeps under carried what each session's head was and where it went. A head unchanged since its last carry is only
  // read; a carry that fails is logged when its reason changes. Returns the carry's answer, or null when this io has no carry.
  const carryOf = async (id, l) => {
    if (shadow || !io.carry) return null;
    const runner = runnerOf(l.host), u = unitOf[id];
    const repo = String(u?.base ?? '').split('@')[0] || String(u?.repository ?? '');
    const before = st.carried?.[l.name];
    const r = !runner ? { ok: false, sha: null, error: 'no runner ' + l.host + ' in the fleet settings' }
      : !u ? { ok: false, sha: null, error: 'no unit ' + id + ' in the queue names its repository' }
      : !hasCheckout(repo) ? { ok: false, sha: null, error: 'repository ' + repo + ' has no checkout in the workspace' }
      : await io.carry(fleet, runner, { name: l.name, repoDir: path.join(fleet.workspace, repo), last: before?.to ? before : null, fetchOrigin: () => fetchOrigin(repo) });
    st.carried ??= {};
    if (r.ok) {
      if (!r.unchanged || before?.error) st.carried[l.name] = { sha: r.sha, to: r.to, at: stamp() };
      if (r.carried) say('carry ' + id + ' ' + l.name + ' on ' + l.host + ': ' + r.sha.slice(0, 12) + ' to ' + r.to + ', ' + r.count + ' commit(s) no origin ref held');
    } else {
      if (before?.error !== r.error) say('carry FAILED ' + id + ' ' + l.name + ' on ' + l.host + ': ' + r.error);
      st.carried[l.name] = { ...(before?.to ? { sha: before.sha, to: before.to } : {}), error: r.error, at: stamp() };
    }
    return r;
  };

  // Cut mark: an ended session cut by its time limit, ended on a non-zero exit or without DONE, or whose head is on no remote after the
  // carry, gets the cut note on its unit's ledgerEntry in the queue file and goes back to the queue as a retry candidate under its next
  // run name; it is never closed. Its launch moves to cut in the state. A unit cut CUT_RETRIES times is held instead. A session that
  // ended on its own BLOCKED line is never cut: it stopped on a blocker it named, and the same prompt meets the same blocker again
  // (gauntlet-skills-1202 and flow-guard-p3-13-1202 ran twice each on 2026-12-02), so its unit stays ended until the person changes the
  // prompt or inputs and starts it with --retry.
  const markCut = (id, l, carry, why) => {
    const u = unitOf[id];
    const note = cutNote({ machine: runnerOf(l.host)?.machine ?? l.host, root: fleet.root, name: l.name, carry });
    const cuts = (st.cut ??= {})[id] = [...(st.cut[id] ?? []), { name: l.name, host: l.host, at: l.at, ended: l.ended, endStatus: l.endStatus, sha: carry?.sha ?? null, why, note }];
    const entry = u ? markLedger(queueFile, id, note) : null;
    if (entry === null) { l.cut = note; say('cut ' + id + ' ' + l.name + ' on ' + l.host + ': ' + why + '; no unit ' + id + ' in the queue to mark, ' + note); return; }
    delete st.launched[id];
    st.retry[id] = (st.retry[id] ?? 0) + 1;
    if (cuts.length >= CUT_RETRIES) {
      st.hold = [...new Set([...(st.hold ?? []), id])];
      say('cut ' + id + ' ' + l.name + ' on ' + l.host + ': ' + why + '; ledger line marked, held after ' + cuts.length + ' cuts (--release starts it as ' + runNameOf(u, st) + ')');
    } else say('cut ' + id + ' ' + l.name + ' on ' + l.host + ': ' + why + '; ledger line marked, runs next as ' + runNameOf(u, st));
  };

  // Which launched units still run: a session wrapper holding its folder, confirmed by the session status when it is gone.
  const running = [];
  for (const [id, l] of Object.entries(st.launched)) {
    if (l.ended) continue;
    if (loads[l.host]?.names.includes(l.name)) { running.push(id); continue; }
    // A runner whose load reading did not answer is unknown, never empty: its sessions stay launched until it answers. On 2026-12-03
    // 11:47-11:54 the leader left the runners' network and the pass cut nine live sessions as "(no session)" (leader 11:5x).
    if (runnerOf(l.host) && !loads[l.host]) { running.push(id); continue; }
    const runner = runnerOf(l.host);
    const s = runner ? (await io.sessionStatus(fleet, runner, l.name)).trim() : 'no runner ' + l.host + ' in the fleet settings';
    if (/running since/.test(s) || s.startsWith(UNREACHABLE)) { running.push(id); continue; }
    if (shadow) continue;
    Object.assign(l, { ended: stamp(), endStatus: s.slice(0, 300) }, runner ? await io.fetchEnded(fleet, runner, l.name) : {});
    // A session that ended on a 429 marks its model throttled; the model pick moves new units off it for a while. The mark lives in the
    // state file, so a restarted watch keeps it. "the model route failed" is the wrapper's end after its route answered 429 four times
    // (2026-12-05 01:25-02:37: 80 sessions on a hard-locked GPT account ended so, none was marked, and each next pick chose GPT again).
    if (/\b429\b|rate.?limit|overloaded|model route failed|billing.?exhausted|hard.?lock|account is blocked/i.test(l.endStatus + ' ' + (l.last ?? ''))) { (st.throttled ??= {})[l.model] = Date.now(); say('throttled ' + l.model + ': ' + id + ' ended on a 429'); }
    say('ended ' + id + ' ' + l.name + ' on ' + l.host + ': ' + (l.last || s.slice(0, 160)) + (l.fetch ? ' | ' + l.fetch + ' (tip ' + l.tip + ')' : ''));
    // A runner that does not answer now still has its head on the remote when its branch tip is the commit an earlier carry placed.
    const before = st.carried?.[l.name];
    const placed = before?.to && before.sha === l.tip ? { ok: true, sha: before.sha, to: before.to } : null;
    const carry = await carryOf(id, l);
    const known = carry?.ok ? carry : placed ?? carry;
    const blocked = /^BLOCKED\b/.test(String(l.last ?? '').trim());
    const why = blocked ? null : cutReason(l.endStatus) ?? (!known || known.ok ? null : 'its head is on no remote');
    if (why) markCut(id, l, known, why);
    save();
  }
  if (!shadow && io.carry) {
    await Promise.all(running.map((id) => carryOf(id, st.launched[id])));
    let backlog = CARRY_BACKLOG;
    for (const [id, l] of Object.entries(st.launched)) {
      if (backlog <= 0) break;
      if (l.ended && !st.carried?.[l.name]) { backlog -= 1; await carryOf(id, l); }
    }
    save();
  }
  // Runner probes and carries can take minutes. Select from the queue as it stands now, not the snapshot used to reconcile sessions.
  let units = readUnits();
  if (autofill && !shadow && !options.only && fleet.autofill) {
    const free = freeSlots({ ...fleet, loads, capOverride });
    const freeSeats = Object.values(free).reduce((a, b) => a + b, 0);
    const waiting = waitingUnits(units, st).filter((u) =>
      !st.preflightHeld?.[u.id] && !st.skillHeld?.[u.id] && !leaderPlacement(u, fleet.runners, place, fleet.leaders)
      && candidatesFor(u, fleet.runners, free, place).some((id) => free[id] > 0)).length;
    if (waiting < freeSeats) {
      // One spare covers the next seat to open between observations without leaving a wave of speculative work queued.
      const limit = freeSeats + 1 - waiting;
      const occupied = units.filter((u) => !st.launched[u.id]?.ended || st.hold?.includes(u.id) || st.skip?.includes(u.id)).map(ledgerKey).filter(Boolean);
      const activeNames = [...new Set([...Object.values(loads).flatMap((l) => l?.names ?? []), ...running.map((id) => st.launched[id].name)])];
      try {
        const candidates = await requestCandidates(fleet.autofill.command, home, { workspace: fleet.workspace, freeSeats, waiting, limit, occupied, activeNames, existingIds: units.map((u) => u.id) });
        const added = appendCandidates({ candidates, fleet, queueFile, limit, ledgerKey, hasCheckout, getState: () => ({ ...loadState(fleet.state), launched: st.launched }) });
        say('autofill: added ' + added.length + ' of ' + limit + ' requested (' + waiting + ' waiting, ' + freeSeats + ' free seats)');
      } catch (e) { say('autofill failed: ' + e.message); }
      units = readUnits();
    }
  }
  const names = Object.fromEntries(units.map((u) => [u.id, runNameOf(u, st)]));
  say('pass: running ' + (running.join(',') || 'none') + ' | ' + fleet.runners.map((r) => {
    const l = loads[r.id];
    const drain = r.drain ? 'drain, takes no new unit; ' : '';
    return r.id + ' ' + drain + (r.leader ? 'leader, takes no unit (' + r.leader + ')' + (l ? ', ' + l.running + ' sessions (' + (l.names.join(',') || '-') + ')' : '') : l ? l.running + '/' + (capOverride ?? r.cap) + ' sessions (' + (l.names.join(',') || '-') + '), ' + l.freeGB + ' GB free' : 'unread');
  }).join(' | '));
  // The commit a unit's base names in its checkout here, after this pass's fetch: origin/main when it names main, else the ref or commit it
  // pins. A pinned full commit id the checkout lacks (a cut session's work sits on a rescue ref) is fetched once by its id; still none is null.
  const commitOf = async (repo, ref) => {
    const dir = path.join(fleet.workspace, repo);
    if (!shadow) await fetchOrigin(repo);
    const want = !ref || ref === 'main' ? 'origin/main' : ref;
    const resolve = async () => { try { return String(await io.git(dir, ['rev-parse', '--verify', '--quiet', want + '^{commit}'])).trim(); } catch { return ''; } };
    let sha = await resolve();
    if (!sha && !shadow && /^[0-9a-f]{40}$/.test(want)) { try { await io.git(dir, ['fetch', '-q', 'origin', want]); } catch {} sha = await resolve(); }
    return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  };
  const preflightOf = fleet.preflight ? (u) => (io.preflight ?? runPreflight)(fleet, u) : null;
  const { shareFile, claudeLaunchPoints: launchPoints } = fleet.models;
  const budget = (u, model, reserve) => claudeAdmission({ shareFile, ledgerFile: shareFile && shareFile + '.dispatch.json', launchPoints, model, minutes: u.minutes ?? 60, reserve });
  const depleted = poolDepleted(shareFile);
  const modelHeld = new Set();
  let listAlerted = false;
  let planned = 0;
  const modelOf = u => {
    let needsReservation = false;
    const admission = model => {
      needsReservation = true;
      const quote = budget(u, model, false);
      return quote.ok && quote.available - planned < launchPoints ? { ok: false, why: 'daily allowance already allocated to earlier picks in this pass' } : quote;
    };
    const chosen = pickModel(u, fleet.models, { admission, depleted, hasGptRoute: !!fleet.routes.gpt, effortPin: pins[u.id] ?? u.effort, throttled: st.throttled, listModels: () => liveModels(fleet.routes.gpt) });
    if (chosen.alert && !listAlerted) { listAlerted = true; say('model list alert: ' + chosen.alert + ' (each unit this pass keeps its named model)'); }
    if (chosen.held) modelHeld.add(u.id);
    else if (needsReservation) planned += launchPoints;
    return { ...chosen, needsReservation };
  };
  const choice = await chooseUnits({ units, state: st, runners: fleet.runners, loads, cap: fleet.cap, minFreeGB: fleet.minFreeGB, capOverride, only: options.only ? list(options.only) : null, place, running, hasCheckout, commitOf, wantsOf, preflightOf, modelOf, leaders: fleet.leaders ?? [] });
  const picks = choice.picks.map((p) => ({ id: p.unit.id, runner: p.runner }));
  // Compare before any launch can change the state a fresh shadow sees.
  if (!shadow && staleCheck && await staleCheck(picks, say)) return { stale: true };
  for (const n of choice.notes) say(n);
  st.leaderRefused = choice.leaderRefused;
  st.skillHeld = choice.skillHeld;
  st.preflightHeld = choice.preflightHeld;
  st.noCheckout = choice.noCheckout;
  if (shadow) {
    for (const p of choice.picks) {
      say('pick ' + p.unit.id + ' -> ' + p.chosen.model + ' ' + p.chosen.effort + ': ' + p.chosen.basis);
      say('would launch ' + p.unit.id + ' ' + names[p.unit.id] + ' on ' + p.runner);
    }
    await sweepResults({ fleet, st, loads, io, say, save, shadow: true });
    say('pass done: would launch ' + (choice.picks.map((p) => p.unit.id).join(',') || 'none') + ', ' + waitingUnits(units, st).length + ' waiting, free ' + Object.entries(choice.free).map(([h, n]) => h + ' ' + n).join(' '));
    return { picks, running, free: choice.free };
  }

  // Inputs, and the shared copies the picks need (once per runner and folder, before any launch).
  for (const p of choice.picks) {
    p.inputs = await io.gatherInputs(fleet, p.unit);
    const text = fs.readFileSync(path.resolve(fleet.inputsRoot, p.unit.prompt), 'utf8');
    p.prompt = path.join(fleet.promptsDir, names[p.unit.id] + '.md');
    fs.mkdirSync(fleet.promptsDir, { recursive: true });
    fs.writeFileSync(p.prompt, promptText(text, { unit: p.unit, runName: names[p.unit.id], notes: [...fleet.promptNotes, ...(p.block ? [p.block] : [])], replace: fleet.promptReplace }));
  }
  const sharedAt = {};
  for (const p of choice.picks) for (const rel of p.inputs.shared) {
    const key = p.runner + ' ' + rel;
    if (sharedAt[key] !== undefined) continue;
    try { const s = await io.ensureShared(fleet, runnerOf(p.runner), rel); sharedAt[key] = s.remote; say('shared ' + rel + ' on ' + p.runner + (s.copied ? ' copied (' + Math.round(s.bytes / 1048576) + ' MB)' : ' already there')); }
    catch (e) { sharedAt[key] = null; say('shared ' + rel + ' on ' + p.runner + ' FAILED: ' + e.message); }
  }
  const launchedNow = [];
  await Promise.all(choice.picks.map((p, i) => sleep(i * STAGGER_MS).then(async () => {
    const { unit: u, runner } = p;
    const name = names[u.id], minutes = u.minutes ?? 60;
    if (p.inputs.shared.some((rel) => !sharedAt[runner + ' ' + rel])) { say('launch HELD ' + u.id + ': its shared input could not be placed on ' + runner); return; }
    const onDisk = listsOf(loadState(fleet.state));
    if (onDisk.hold.has(u.id) || onDisk.skip.has(u.id)) { say('launch HELD ' + u.id + ': ' + (onDisk.hold.has(u.id) ? 'held' : 'skipped') + ' in the state file while this pass ran'); return; }
    const { chosen } = p;
    say('pick ' + u.id + ' -> ' + chosen.model + ' ' + chosen.effort + ': ' + chosen.basis);
    if (chosen.needsReservation) {
      const reserved = budget(u, chosen.model, true);
      if (!reserved.ok) { modelHeld.add(u.id); say('launch HELD ' + u.id + ': ' + reserved.why); return; }
    }
    // launchFile spreads sessionPrompts into launch.json. Use a per-launch copy so needs never carries over to another unit.
    const launchFleet = { ...fleet, sessionPrompts: { ...fleet.sessionPrompts, needs: u.needs } };
    const started = await io.startSession(launchFleet, runnerOf(runner), {
      name, promptFile: p.prompt, repoDir: path.join(fleet.workspace, p.repo), sha: p.sha, mode: 'write', model: chosen.model, effort: chosen.effort, minutes,
      branch: 'fleet/' + name, cap: capOverride ?? runnerOf(runner).cap, inputsDir: p.inputs.bytes > 0 || p.inputs.skipped || p.inputs.shared.length ? p.inputs.dir : null,
      links: p.inputs.shared.map((rel) => ({ rel, target: sharedAt[runner + ' ' + rel] })),
    });
    // A folder of the unit's name already on the runner was left by a launch this state never recorded: with no live wrapper it is a
    // cut session, kept as it is, and the unit runs again under the next retry name; with a live one it is the unit's own session, now
    // recorded so its end is noticed. Either way the unit stops failing on the name at every pass.
    if (started.exists === 'cut') {
      st.retry[u.id] = (st.retry[u.id] ?? 0) + 1;
      say('cut session ' + name + ' on ' + runner + ' (its folder has no record here and no live wrapper, kept): ' + u.id + ' runs next as ' + runNameOf(u, st));
      save();
      return;
    }
    if (started.exists === 'live') {
      st.launched[u.id] = { name, host: runner, at: stamp(), model: null, minutes, adopted: true };
      say('adopted ' + u.id + ' ' + name + ' on ' + runner + ': a live session of that name that this state had not recorded');
      save();
      return;
    }
    say((started.ok ? 'launched ' : 'launch FAILED ') + u.id + ' ' + name + ' on ' + runner + ' (' + chosen.model + ', ' + minutes + ' min, inputs ' + Math.round(p.inputs.bytes / 1048576) + ' MB' + (p.inputs.shared.length ? ' + shared ' + p.inputs.shared.join(',') : '') + ', ' + p.inputs.skipped + ' left out)' + (started.ok ? '' : ': ' + started.message.slice(-300)));
    if (!started.ok) return;
    st.launched[u.id] = { name, host: runner, at: stamp(), kind: chosen.kind, model: chosen.model, minutes, effort: chosen.effort };
    launchedNow.push(u.id);
    save();
  })));
  const waiting = waitingUnits(units, st);
  await sweepResults({ fleet, st, loads, io, say, save });
  const stillRunning = [...running, ...launchedNow];
  const waitingFor = runnableBy(waiting.filter((u) => !Object.hasOwn(st.preflightHeld, u.id) && !modelHeld.has(u.id)), {
    runners: fleet.runners, loads, running: stillRunning, units, place, wantsOf,
  });
  delete st.stall;
  st.lastPass = { at: stamp(), launched: launchedNow, waiting: waiting.length, free: choice.free, waitingFor };
  st.waits = countWaits(units, st, choice.waits);
  const alerts = Object.entries(st.waits).filter(([, wait]) => wait.alerted);
  writeWaitAlerts(fleet.alertFile, alerts);
  save();
  say('pass done: launched ' + (launchedNow.join(',') || 'none') + ', ' + Object.keys(st.launched).length + ' started so far, ' + waiting.length + ' waiting, free ' + Object.entries(choice.free).map(([h, n]) => h + ' ' + n).join(' ') + (alerts.length ? ' | queue wait alerts: ' + alerts.map(([id]) => id).join(',') : ''));
  return { picks, launched: launchedNow, running, free: choice.free };
}

// Results nobody brought home: a finished session (out/DONE) on a runner that this state never launched, that no results folder here
// holds and that no other pipeline brings home (sweep.skip), finished within sweep.hours, whether the queue or a person started it. Each
// is fetched home, kept under found in the state and written as an alert line to the alert file beside the state.
export async function sweepResults({ fleet, st, loads, io, say, save, shadow = false, now = Date.now() }) {
  const known = new Set([...Object.values(st.launched), ...Object.values(st.cut ?? {}).flat()].map((l) => l.name));
  const since = now - fleet.sweep.hours * 3600000;
  let budget = SWEEP_MAX;
  for (const runner of fleet.runners) {
    if (!loads[runner.id] || budget <= 0) continue;
    for (const s of await io.doneSessions(fleet, runner)) {
      if (budget <= 0) break;
      if (known.has(s.name) || st.found?.[s.name] || s.doneAt < since || fleet.sweep.skip.some((re) => re.test(s.name)) || fs.existsSync(path.join(fleet.resultsDir, s.name, 'out'))) continue;
      if (shadow) { say('would fetch result ' + s.name + ' on ' + runner.id); continue; }
      budget -= 1;
      const got = await io.fetchEnded(fleet, runner, s.name);
      (st.found ??= {})[s.name] = { host: runner.id, at: stamp(), doneAt: new Date(s.doneAt).toLocaleString('sv-SE'), ...got };
      const line = 'found result ' + s.name + ' on ' + runner.id + ', done ' + st.found[s.name].doneAt + ', that nobody brought home: ' + (got.last || 'no STATUS.md line') + (got.fetch ? ' | ' + got.fetch + ' (tip ' + got.tip + ')' : '');
      say(line);
      fs.appendFileSync(fleet.alertFile, '- ' + stamp() + ' ' + line + '\n');
      save();
    }
  }
}

// --watch: a pass now and again one minute after each pass ends, until the process is stopped. A pass that fails is logged and the next
// one runs on time, since one bad input once aborted a whole pass. The settings and the register are read again before each pass, so a
// cap or priority changed there holds from the next pass; settings that no longer read leave the last ones in force. --skip, --hold,
// --release and --retry change the kept state once, at the first pass; --only, --place, --cap and --effort hold for every pass.
export async function watchQueue(ctx, { gapMs = WATCH_GAP_MS, signal, checkEvery = WATCH_CHECK_EVERY, beforePass } = {}) {
  const { skip, hold, release, retry, ...each } = ctx.options ?? {};
  let fleet = ctx.fleet, pass = 0;
  const readSettings = () => ctx.fleetFile ? readFleet(ctx.fleetFile, { queueFile: ctx.queueFile, home: ctx.home }) : ctx.fleet;
  const note = (text) => { const line = stamp() + ' ' + text; if (!ctx.shadow) fs.appendFileSync(fleet.log, line + '\n'); ctx.onLine?.(line); };
  const staleCheck = async (picks, say) => {
    let fresh;
    try {
      fresh = await fillPass({ ...ctx, fleet: readSettings(), options: each, shadow: true, onLine: undefined });
    } catch (e) { say('watcher self-check failed: ' + e.message); return false; }
    const watched = new Set(picks.map((p) => p.id));
    const shadow = new Set(fresh.picks.map((p) => p.id));
    const onlyWatch = [...watched].filter((id) => !shadow.has(id));
    const onlyShadow = [...shadow].filter((id) => !watched.has(id));
    if (!onlyWatch.length && !onlyShadow.length) return false;
    say('watcher stale: watch-only ' + (onlyWatch.join(',') || '-') + '; shadow-only ' + (onlyShadow.join(',') || '-') + '; discarding the plan and rereading inputs');
    return true;
  };
  while (!signal?.aborted) {
    pass += 1;
    try { fleet = readSettings(); } catch (e) { note('settings not read again, the last ones hold: ' + e.message); }
    if (!ctx.shadow) beforePass?.(note);
    try {
      // Do not check the first pass, where state options can be applied only once.
      const result = await fillPass({ ...ctx, fleet, autofill: true, options: pass === 1 ? ctx.options : each, staleCheck: pass > 1 && pass % checkEvery === 0 ? staleCheck : null });
      if (result.stale && !signal?.aborted) {
        // A new pass resets all transient decisions. Launch history, holds and throttles remain on disk.
        fleet = readSettings();
        await fillPass({ ...ctx, fleet, autofill: true, options: each });
      }
    } catch (e) { note('pass error: ' + e.message); }
    if (!signal?.aborted) await sleep(gapMs);
  }
}
