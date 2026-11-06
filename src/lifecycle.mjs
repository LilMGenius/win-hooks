// The lifecycle every tool adapter shares. An adapter declares, per operation, the official route
// it runs on each OS or an unsupported entry naming the source that says why; nothing here guesses
// a command. Planning is pure and returns argument arrays, never a shell string. A preflight then
// explains every blocker before anything changes: the route's manager missing from PATH, a version
// the manager cannot pin, or an existing copy owned by another installer, which agenv never
// overwrites or duplicates. Applying runs the arrays through src/runtime.mjs and checks the
// postcondition from a fresh launch (a process started from the registry or a login shell), since a
// child of this process inherits a PATH the next terminal may not have.
//
// Folded from adapter_ecosystem's draft (plan tasks 25-33) with three changes: a batch shim runs
// its script under Node through launchCommand instead of through cmd.exe, which task 3 refuses;
// the preflight above; and the fresh-launch postcondition.
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OPERATIONS, defineAdapter, launchCommand, whichAll } from './adapters.mjs';
import { digest } from './canonical.mjs';
import { download } from './download.mjs';
import { run } from './runtime.mjs';

export const OS_OF = Object.freeze({ win32: 'windows', darwin: 'macos', linux: 'linux' });
export const osOf = (platform) => OS_OF[platform] ?? platform;
const PIN_MODES = ['exact', 'prefix', 'table'];

export class LifecycleError extends Error {
  // status is the result a preflight reports for this error (failed unless the route says
  // otherwise, e.g. unsupported for a version it carries no digest for).
  constructor(code, message, detail, status = 'failed') {
    super(message);
    this.code = code;
    this.detail = detail;
    this.status = status;
  }
}

// One official route for one operation on the OSes it names.
//   plan(ctx, inputs)     the steps: { run: [command, ...args] }, { fetch: { url, sha256, as } },
//                         { script: { url, sha256, shell, args } } or { pathAdd: dir }
//   manager               the command the route needs on PATH, checked before anything runs
//   managerHint           how a person gets that manager, shown when it is missing
//   owner                 the classifyManager id an existing copy must have for agenv to touch it
//   pin                   exact: the manager installs the named version; prefix: it installs what
//                         it offers, which available() reports and the pin must prefix; table: the
//                         route carries a digest per version and refuses any other
//   requires              adapter ids that must be installed first
//   installRoot, integrity  where the bytes land and how they are verified, for the report
//   apply(ctx, inputs, helpers)  for an operation whose later steps depend on what earlier ones
//                         observed (a service start that first reads who holds its port); returns
//                         { status, summary, detail, records } and replaces runSteps
//   verify(after, inputs, ctx)  the postcondition read from a fresh detection, used instead of a
//                         fresh launch for tools agenv keeps off PATH (an owned versioned install)
//   absentReason          why the OSes the route omits have none, when that gap is agenv's
//   managerFrom           the adapter in requires that brings the manager (node brings npm): a
//                         manager missing now is then not a blocker, since it arrives first
//   satisfied(observation, inputs)  configure only: whether the machine already holds these
//                         settings, so load plans the action only when it would change something
//   offers(ctx, version)  whether this route can install that exact version; a route that cannot is
//                         skipped for the next route on the same OS (a vendor's versioned archive
//                         after a package manager that has moved on)
//   name                  how the plan names the route when it reports what it tried
//   orderAfter            adapter ids this route runs after when the same load installs or updates
//                         them; unlike requires, it never adds them to a load
export function route({ os: oses, plan, permissions = [], requires = [], source, idempotent = false, manager = null, managerHint = null, managerFrom = null, satisfied = null, offers = null, name = null, owner = null, pin = 'exact', available = null, installRoot = null, integrity = null, apply = null, verify = null, absentReason = null, orderAfter = [] }) {
  if (!Array.isArray(oses) || !oses.length) throw new Error('a route names the OSes it applies to');
  if (typeof plan !== 'function') throw new Error('a route needs plan()');
  if (!source) throw new Error('a route cites its official source');
  if (!PIN_MODES.includes(pin)) throw new Error('pin is one of ' + PIN_MODES.join(', '));
  if (pin === 'prefix' && typeof available !== 'function') throw new Error('a prefix-pinned route reports the version its manager offers through available()');
  if (managerFrom && !requires.includes(managerFrom)) throw new Error('managerFrom must name an adapter the route requires');
  return Object.freeze({ supported: true, kind: 'route', os: [...oses], plan, permissions: [...permissions], requires: [...requires], source, idempotent, manager, managerHint, managerFrom, satisfied, offers, name, owner, pin, available, installRoot, integrity, apply, verify, absentReason, orderAfter: [...orderAfter] });
}

// os narrows the entry to the OSes it explains, so one operation can give each platform its own
// reason; without it the entry covers every OS no route names.
export function unsupported(reason, source, { os: oses = null } = {}) {
  if (!reason || !source) throw new Error('an unsupported operation names its reason and source');
  return Object.freeze({ supported: false, kind: 'unsupported', reason, source, ...(oses ? { os: [...oses] } : {}) });
}

// Another owner carries the operation (settings restored by load, an app that updates itself).
export function notApplicable(reason, source) {
  if (!reason || !source) throw new Error('a not-applicable operation names its reason and source');
  return Object.freeze({ supported: false, kind: 'not-applicable', reason, source });
}

// A step only a person can take (an interactive app installer, enabling WSL, a reboot): planned
// as needs-consent with the instruction, never run by agenv.
export function userAction({ os: oses = ['windows', 'macos', 'linux'], instruction, source }) {
  if (!instruction || !source) throw new Error('a user action names its instruction and source');
  return Object.freeze({ supported: true, kind: 'user-action', userConsent: true, os: [...oses], instruction, source, permissions: [], requires: [], plan: () => [] });
}

// Authentication is the person's own step with the provider; the adapter says how to start it and
// never stores or copies a credential.
export function userAuth({ instruction, source, probe = null }) {
  return Object.freeze({ supported: true, kind: 'user-auth', userAction: true, os: ['windows', 'macos', 'linux'], instruction, source, probe, permissions: [], requires: [], plan: () => [] });
}

const asList = (decl) => (Array.isArray(decl) ? decl : [decl]);

export function lifecycleAdapter({ id, detect, commands, versionArgs = ['--version'], parseVersion = null, operations, sources, capabilities = [], surface = 'cli', exclusive = [], defaultVersion = null }) {
  for (const op of OPERATIONS) if (op !== 'detect' && !operations[op]) throw new Error(id + ' leaves ' + op + ' undeclared; declare a route or unsupported');
  for (const op of Object.keys(operations)) if (!OPERATIONS.includes(op) || op === 'detect') throw new Error(id + ' declares unknown operation ' + op);
  if (!Array.isArray(commands) || !commands.length) throw new Error(id + ' names no command a fresh launch must find');
  const ops = Object.fromEntries(Object.entries(operations).map(([k, v]) => [k, Object.freeze(asList(v))]));
  const base = defineAdapter({ id, detect, capabilities });
  return Object.freeze({ ...base, lifecycle: true, commands: [...commands], versionArgs: [...versionArgs], parseVersion, surface, sources: [...sources], operations: Object.freeze(ops), exclusive: [...exclusive], defaultVersion });
}

// The declaration that applies on this OS: the first route naming it, else the reason none does.
export function declarationFor(adapter, operation, platform) {
  const where = osOf(platform);
  const list = adapter.operations[operation];
  if (!list) return { supported: false, reason: 'operation ' + operation + ' is not declared', source: null };
  const hit = list.find((d) => d.supported && d.os.includes(where));
  if (hit) return hit;
  const declined = list.find((d) => !d.supported && d.os?.includes(where)) ?? list.find((d) => !d.supported && !d.os);
  if (declined) return declined;
  const explained = list.find((d) => d.absentReason);
  return { supported: false, kind: 'unsupported', reason: explained?.absentReason ?? adapter.id + ' ' + operation + ' has no official route on ' + where, source: list[0]?.source ?? null };
}

// A pin matches a version it equals or prefixes at a component boundary: 2.47 matches 2.47.1.
export function versionMatches(version, pin) {
  if (!version || !pin) return false;
  return version === pin || version.startsWith(pin + '.') || version.startsWith(pin + '-');
}

// What an operation would do on this platform, without doing it or reading anything.
export function planOperation(adapter, operation, ctx, inputs = {}, chosen = null) {
  const decl = chosen ?? declarationFor(adapter, operation, ctx.platform);
  if (!decl.supported) return { status: decl.kind === 'not-applicable' ? 'not-applicable' : 'unsupported', reason: decl.reason, source: decl.source };
  if (decl.userAction) return { status: 'needs-auth', reason: decl.instruction, source: decl.source, steps: [] };
  if (decl.userConsent) return { status: 'needs-consent', reason: decl.instruction, source: decl.source, steps: [] };
  const steps = decl.plan(ctx, inputs);
  for (const s of steps) {
    if (s.run && (!Array.isArray(s.run) || !s.run.length || s.run.some((a) => typeof a !== 'string'))) throw new LifecycleError('bad-step', adapter.id + ' produced a run step that is not an argument array');
    if ((s.script || s.fetch) && !/^[0-9a-f]{64}$/.test((s.script ?? s.fetch).sha256 ?? '')) throw new LifecycleError('missing-digest', adapter.id + ' would fetch bytes without their sha256');
    // A file the route writes or removes stays inside the root this adapter owns.
    for (const target of [s.write?.path, s.remove?.path, s.fetch?.to].filter(Boolean)) {
      if (!ctx.installRoot || !inside(ctx.installRoot, target)) throw new LifecycleError('outside-owned-root', adapter.id + ' would write or remove ' + target + ' outside its owned root');
    }
  }
  return { status: 'planned', route: decl, steps, permissions: decl.permissions, requires: decl.requires, source: decl.source };
}

function inside(root, p) {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const blocked = (status, code, reason, source = null, extra = {}) => ({ status: 'blocked', blocked: { status, code, reason }, source, ...extra });

// Everything that would stop the operation, read before anything changes. observation is the
// adapter's detection on this machine.
// Exact pins (the founder ruling of 2026-11-04): every route on this OS that can say whether it
// offers the exact version is asked in order, and the first that does is used; when none does, the
// tool is blocked, naming the version and every route tried. Nothing installs a nearby version.
export async function preflight(adapter, operation, ctx, inputs = {}, observation = null) {
  const where = osOf(ctx.platform);
  const routes = (adapter.operations[operation] ?? []).filter((d) => d.supported && d.kind === 'route' && d.os.includes(where));
  if (!inputs.version || !['install', 'update'].includes(operation) || !routes.some((d) => d.offers)) return preflightRoute(adapter, operation, ctx, inputs, observation, null);
  const tried = [];
  const unread = [];
  for (const d of routes) {
    if (d.offers) {
      // A route whose offers check could not answer (a manager that timed out or failed) is not a
      // route that lacks the version: it is tried and named with the cause.
      let ok = false;
      try { ok = await d.offers(ctx, inputs.version); } catch (e) { unread.push((d.name ?? d.manager ?? 'route') + ': ' + (e.message ?? String(e))); }
      if (!ok) { tried.push(d.name ?? d.manager ?? 'route'); continue; }
    }
    const ready = await preflightRoute(adapter, operation, ctx, inputs, observation, d);
    if (ready.status === 'blocked' && ready.blocked.code === 'missing-manager' && routes.indexOf(d) < routes.length - 1) { tried.push((d.name ?? d.manager) + ' (missing)'); continue; }
    return tried.length ? { ...ready, tried } : ready;
  }
  if (unread.length) return blocked('failed', 'offer-unreadable', 'could not read which ' + adapter.id + ' versions are offered (' + unread.join('; ') + '), so whether ' + inputs.version + ' can be installed is unknown', routes[0]?.source ?? null, { tried });
  return blocked('unsupported', 'version-unavailable', adapter.id + ' ' + inputs.version + ' is offered by none of the routes tried: ' + tried.join(', ') + '; agenv installs only the exact version', routes[0]?.source ?? null, { tried });
}

async function preflightRoute(adapter, operation, ctx, inputs, observation, chosen) {
  let planned;
  try { planned = planOperation(adapter, operation, ctx, inputs, chosen); }
  catch (e) { return blocked(e.status ?? 'failed', e.code ?? 'bad-route', e.message); }
  if (planned.status === 'unsupported') return blocked('unsupported', 'unsupported', planned.reason, planned.source);
  if (planned.status === 'not-applicable') return blocked('unsupported', 'not-applicable', planned.reason, planned.source);
  if (planned.status === 'needs-auth') return blocked('needs-auth', 'user-auth', planned.reason, planned.source);
  if (planned.status === 'needs-consent') return blocked('needs-consent', 'user-action', planned.reason, planned.source);
  const r = planned.route;
  const facts = { route: r, permissions: r.permissions, requires: r.requires, source: r.source, installRoot: r.installRoot, integrity: r.integrity, pin: r.pin };
  if (r.manager) {
    const found = await whichAll(r.manager, { env: ctx.env ?? process.env, platform: ctx.platform });
    if (!found.length && !r.managerFrom) return blocked('failed', 'missing-manager', r.manager + ' is not on PATH, and ' + adapter.id + ' ' + operation + ' on ' + osOf(ctx.platform) + ' goes through it' + (r.managerHint ? '; ' + r.managerHint : ''), r.source, facts);
  }
  if (['install', 'update', 'repair'].includes(operation) && observation?.installed) {
    const owner = observation.route?.manager ?? null;
    if (r.owner && owner !== r.owner) {
      const where = observation.route?.realPath ?? 'PATH';
      return blocked('conflict', 'foreign-install', adapter.id + ' ' + (observation.route?.version ?? '') + ' at ' + where + ' was installed by ' + (owner ?? 'an installer agenv does not recognise') + '; agenv will not change a copy another installer owns or add a second beside it, so update or remove it there first', r.source, facts);
    }
  }
  if (r.pin === 'prefix') {
    let offered;
    try { offered = await r.available(ctx, inputs); }
    catch (e) { return blocked('failed', 'offer-unreadable', 'could not read which ' + adapter.id + ' version ' + r.manager + ' offers: ' + e.message, r.source, facts); }
    if (!versionMatches(offered, inputs.version)) return blocked('unsupported', 'unpinnable', r.manager + ' offers ' + adapter.id + ' ' + (offered ?? 'no version') + ' and cannot install ' + inputs.version + '; pin a version it offers', r.source, facts);
  }
  return { status: 'planned', steps: planned.steps, ...facts };
}

const PRIVILEGE = /access is denied|permission denied|requires elevation|administrator|are you root|a password is required|0x80070005|EACCES|EPERM/i;

// Where a fresh launch would find command: the PATH the registry holds on Windows, a login shell
// elsewhere. A prerequisite installed earlier in the same run (Node for npm) is on that PATH and
// not on this process's.
export async function freshWhich(command, ctx) {
  if (ctx.freshWhich) return ctx.freshWhich(command);
  const env = ctx.env ?? process.env;
  if (ctx.platform === 'win32') {
    const value = await freshPath(ctx);
    return (await whichAll(command, { env: { PATH: value, PATHEXT: env.PATHEXT }, platform: 'win32' }))[0] ?? null;
  }
  const { terminalProbe } = await import('./platform/posix-path.mjs');
  const [exe, ...args] = terminalProbe({ shell: env.SHELL || '/bin/bash', home: ctx.home, user: env.USER ?? os.userInfo().username, command });
  args[args.length - 1] = 'command -v ' + "'" + command.replaceAll("'", "'\\''") + "'";
  const r = await run({ executable: exe, args, env, timeoutMs: 60_000 });
  const found = r.stdout.text.trim().split('\n')[0];
  return r.status === 'satisfied' && path.isAbsolute(found ?? '') ? found : null;
}

// The PATH a new terminal on Windows starts with: the machine and user values the registry holds,
// variables expanded. null elsewhere, where a login shell builds it.
export async function freshPath(ctx) {
  if (ctx.freshPath) return ctx.freshPath();
  if (ctx.platform !== 'win32') return null;
  const env = ctx.env ?? process.env;
  const { readPath } = await import('./platform/windows-path.mjs');
  const p = readPath();
  const expand = (v) => v.replace(/%([^%]+)%/g, (m, k) => env[Object.keys(env).find((x) => x.toUpperCase() === k.toUpperCase())] ?? m);
  return [p.machine.value, p.user.value].filter(Boolean).map(expand).join(';');
}

function sameHome(home) {
  if (!home) return true;
  const real = (p) => { try { return realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
  return real(home) === real(os.homedir());
}

// The command's file and the PATH its child needs: a command found only by a fresh launch runs
// with its own folder first on PATH, so a script that starts with #!/usr/bin/env node finds the
// Node beside it.
async function resolveCommand(command, ctx) {
  if (path.isAbsolute(command)) return { file: command, fresh: false };
  const found = await whichAll(command, { env: ctx.env ?? process.env, platform: ctx.platform });
  if (found.length) return { file: found[0], fresh: false };
  // A fresh launch reads this user's own PATH, so it is asked only for a run acting on this user's
  // home; a run on another home (a test's disposable one) would otherwise start the person's real
  // tool (reported by adapter_ecosystem: a fixture's codex step ran the founder's codex.exe).
  if (!ctx.freshWhich && !sameHome(ctx.home)) throw new LifecycleError('command-missing', command + ' is not on PATH');
  const fresh = await freshWhich(command, ctx).catch(() => null);
  if (!fresh) throw new LifecycleError('command-missing', command + ' is not on PATH, here or in a fresh launch');
  return { file: fresh, fresh: true };
}

function childEnv(ctx, resolved, extra = {}) {
  const env = { ...(ctx.env ?? process.env), ...extra };
  if (!resolved?.fresh) return env;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  env[key] = path.dirname(resolved.file) + path.delimiter + (env[key] ?? '');
  return env;
}

const SHELLS = {
  sh: (file) => ['/bin/sh', [file]],
  bash: (file) => ['/bin/bash', [file]],
  powershell: (file) => [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]],
};

const fill = (args, vars) => args.map((a) => a.replace(/\{([a-z]+)\}/g, (m, k) => (k in vars ? vars[k] : m)));

async function addToPath(dir, ctx) {
  if (ctx.addToPath) return ctx.addToPath(dir);
  // A folder under the temp directory never belongs on a person's PATH; reaching here with one
  // means a test or a staging run forgot to stub PATH, and writing it would outlive the run.
  const tmp = (await import('node:fs')).realpathSync.native(os.tmpdir()).toLowerCase();
  const at = path.resolve(dir).toLowerCase();
  if (at === tmp || at.startsWith(tmp + path.sep) || at.startsWith(os.tmpdir().toLowerCase() + path.sep)) throw new LifecycleError('temp-path', 'refusing to put ' + dir + ' on PATH: it is inside the temp directory');
  if (ctx.platform === 'win32') {
    // The Windows user PATH is one registry value for the user this process runs as, so a run
    // acting on another home (a test's disposable home) never writes it.
    const { realpathSync } = await import('node:fs');
    const real = (p) => { try { return realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
    if (ctx.home && real(ctx.home) !== real(os.homedir())) throw new LifecycleError('foreign-home', 'refusing to change the user PATH for a run acting on another home: ' + ctx.home);
    const { planPath, readPath, writePath } = ctx.windowsPath ?? (await import('./platform/windows-path.mjs'));
    const p = planPath({ current: readPath().user.value, entries: [dir] });
    if (p.changed) writePath('User', p.value);
    return { changed: p.changed };
  }
  const { applyPlan, planPosixPath } = await import('./platform/posix-path.mjs');
  const p = planPosixPath({ platform: ctx.platform, home: ctx.home, dir, shell: (ctx.env ?? process.env).SHELL });
  if (p.status === 'failed') throw new LifecycleError('path-failed', p.failures.map((f) => f.reason).join('; '));
  return p.actions.length ? applyPlan(p) : { changed: false };
}

export async function runSteps(steps, ctx, { timeoutMs = 900_000 } = {}) {
  const records = [];
  const vars = {};
  for (const s of steps) {
    if (s.fetch) {
      const got = await download({ url: s.fetch.url, sha256: s.fetch.sha256, cacheDir: ctx.cacheDir ?? path.join(os.tmpdir(), 'agenv-downloads'), fetchImpl: ctx.fetchImpl });
      if (s.fetch.to) { mkdirSync(path.dirname(s.fetch.to), { recursive: true }); copyFileSync(got.path, s.fetch.to); }
      vars[s.fetch.as ?? 'file'] = s.fetch.to ?? got.path;
      records.push({ fetched: s.fetch.url, sha256: got.sha256, ...(s.fetch.to ? { to: s.fetch.to } : {}) });
      continue;
    }
    if (s.mkdir) { const dir = s.mkdir.path ?? s.mkdir; mkdirSync(dir, { recursive: true }); records.push({ mkdir: dir }); continue; }
    if (s.write) {
      mkdirSync(path.dirname(s.write.path), { recursive: true });
      writeFileSync(s.write.path, s.write.text, s.write.mode ? { mode: s.write.mode } : undefined);
      records.push({ write: s.write.path });
      continue;
    }
    if (s.remove) { rmSync(s.remove.path, { recursive: true, force: true, maxRetries: 3 }); records.push({ remove: s.remove.path }); continue; }
    if (s.pathAdd) { records.push({ pathAdd: s.pathAdd, ...(await addToPath(s.pathAdd, ctx)) }); continue; }
    let exe;
    let args;
    let resolved = null;
    if (s.run) {
      resolved = await resolveCommand(s.run[0], ctx);
      const launch = await launchCommand(resolved.file, fill(s.run.slice(1), vars), ctx);
      if (launch.ambiguity) throw new LifecycleError('batch-shim', launch.ambiguity.detail);
      ({ executable: exe, args } = launch);
    } else if (s.script) {
      const got = await download({ url: s.script.url, sha256: s.script.sha256, cacheDir: ctx.cacheDir ?? path.join(os.tmpdir(), 'agenv-downloads'), fetchImpl: ctx.fetchImpl });
      // PowerShell refuses -File on a name without .ps1, so the verified bytes get the shell's extension.
      const named = got.path + (s.script.shell === 'powershell' ? '.ps1' : '.sh');
      if (!existsSync(named)) copyFileSync(got.path, named);
      [exe, args] = SHELLS[s.script.shell](named);
      args = [...args, ...(s.script.args ?? [])];
    } else throw new LifecycleError('bad-step', 'unknown step ' + JSON.stringify(s));
      const r = await run({ executable: exe, args, env: childEnv(ctx, resolved, s.env ?? {}), timeoutMs: s.timeoutMs ?? timeoutMs, cwd: ctx.cwd });
    records.push({ executable: exe, args, exit: r.exit, status: r.status, error: r.error, stdout: r.stdout.sha256, stderr: r.stderr.sha256 });
    if (r.status !== 'satisfied' && !s.allowFailure) {
      const tail = (r.stderr.text || r.stdout.text).slice(-400);
      const code = PRIVILEGE.test(tail) ? 'privilege-denied' : 'step-failed';
      throw Object.assign(new LifecycleError(code, path.basename(exe) + ' exited ' + (r.exit ?? r.error) + (code === 'privilege-denied' ? ' without the rights it needs' : '') + ': ' + tail.trim()), { records });
    }
  }
  return records;
}

// Runs one argument array the way a run step does and returns the runtime's record, for routes
// whose apply() reads a command's output before deciding the next step.
export async function runArgv(argv, ctx, { timeoutMs = 600_000, env = {} } = {}) {
  const resolved = await resolveCommand(argv[0], ctx);
  const launch = await launchCommand(resolved.file, argv.slice(1), ctx);
  if (launch.ambiguity) throw new LifecycleError('batch-shim', launch.ambiguity.detail);
  return run({ executable: launch.executable, args: launch.args, env: childEnv(ctx, resolved, env), timeoutMs, cwd: ctx.cwd });
}

// What a new terminal or shortcut would start for command: Windows reads PATH from the registry
// through a task in the user's desktop session, POSIX starts a login shell with a cleared
// environment. A status of unverified means no such launch could be observed.
// versionArgs is how the command reports its version (tmux answers -V and rejects --version).
export async function freshLaunch(ctx, command, versionArgs = ['--version']) {
  if (ctx.freshLaunch) return ctx.freshLaunch(command, versionArgs);
  if (ctx.platform === 'win32') {
    const { freshLaunch: launch } = await import('./platform/windows-path.mjs');
    const f = launch(command);
    if (f.logonType === 'none') return { status: 'unverified', reason: f.reason };
    if (!f.matches?.length) return { status: 'failed', reason: 'a fresh launch does not find ' + command };
    return { status: 'satisfied', selected: f.matches[0], versionText: f.version ?? '' };
  }
  const { terminalProbe } = await import('./platform/posix-path.mjs');
  const env = ctx.env ?? process.env;
  const [exe, ...args] = terminalProbe({ shell: env.SHELL || '/bin/bash', home: ctx.home, user: env.USER ?? os.userInfo().username, command });
  const q = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'";
  args[args.length - 1] = 'command -v ' + q(command) + ' && ' + q(command) + ' ' + versionArgs.map(q).join(' ');
  const r = await run({ executable: exe, args, env, timeoutMs: 60_000 });
  const [found, ...rest] = r.stdout.text.trim().split('\n');
  if (r.status !== 'satisfied' || !found) return { status: 'failed', reason: 'a fresh login shell does not find ' + command };
  return { status: 'satisfied', selected: found, versionText: rest.join('\n') };
}

function versionOf(adapter, text) {
  if (adapter.parseVersion) return adapter.parseVersion(text);
  const m = String(text ?? '').match(adapter.versionPattern ?? /(\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : null;
}

// Carries one operation out, then checks its postcondition: after install, update or repair a
// fresh launch must start the command at the pinned version; after uninstall detection must no
// longer find it.
export async function applyOperation(adapter, operation, ctx, inputs = {}, { observation = null } = {}) {
  const ready = await preflight(adapter, operation, ctx, inputs, observation ?? (await adapter.detect(ctx)));
  if (ready.status === 'blocked') return { status: ready.blocked.status, code: ready.blocked.code, summary: ready.blocked.reason, records: [] };
  const r = ready.route;
  if (r.apply || r.verify) return applyVerified(adapter, operation, ctx, inputs, ready);
  let records;
  try { records = await runSteps(ready.steps, ctx); }
  catch (e) { return { status: 'failed', code: e.code, summary: (e.code ? e.code + ': ' : '') + e.message, records: e.records ?? [] }; }
  if (operation === 'uninstall') {
    const after = await adapter.detect(ctx);
    return after.installed === false ? { status: 'changed', summary: adapter.id + ' is no longer found', records } : { status: 'failed', code: 'still-installed', summary: 'uninstall ran but ' + adapter.id + ' is still found', records };
  }
  if (!['install', 'update', 'repair'].includes(operation)) return { status: 'changed', summary: operation + ' done', records };
  const launch = await freshLaunch(ctx, adapter.commands[0], adapter.versionArgs);
  if (launch.status !== 'satisfied') return { status: 'failed', code: launch.status === 'unverified' ? 'launch-unverified' : 'launch-failed', summary: operation + ' ran, but ' + launch.reason, records, launch };
  const version = versionOf(adapter, launch.versionText);
  if (inputs.version && !versionMatches(version, inputs.version)) return { status: 'failed', code: 'version-mismatch', summary: 'a fresh launch starts ' + adapter.id + ' ' + (version ?? 'of unknown version') + ' from ' + launch.selected + ', not ' + inputs.version, records, launch };
  return { status: 'changed', summary: adapter.id + ' ' + version + ' starts from a fresh launch at ' + launch.selected, records, launch: { ...launch, version } };
}

// A route with its own apply or verify: the apply's own non-changed outcome (satisfied, conflict,
// failed) is the result as it stands; otherwise the postcondition is read from a fresh detection.
async function applyVerified(adapter, operation, ctx, inputs, ready) {
  const r = ready.route;
  let records = [];
  let outcome = null;
  try {
    if (r.apply) ({ records = [], ...outcome } = (await r.apply(ctx, inputs, { runSteps, runArgv, steps: ready.steps })) ?? {});
    else records = await runSteps(ready.steps, ctx);
  } catch (e) {
    return { status: 'failed', code: e.code, summary: (e.code ? e.code + ': ' : '') + e.message, records: e.records ?? [] };
  }
  if (outcome?.status && outcome.status !== 'changed') return { records, ...outcome };
  const after = await adapter.detect(ctx);
  const ok = r.verify ? (await r.verify(after, inputs, ctx)) === true : operation === 'uninstall' ? after.installed === false : true;
  if (!ok) return { status: 'failed', code: 'postcondition', summary: operation + ' ran but a fresh detection does not show its postcondition', records, after };
  // A verify that read a fresh launch records it on after.launch, so the summary names what started.
  const launchedAt = after.launch?.selected ? adapter.id + ' ' + (after.launch.version ?? '') + (after.launch.foundOnly ? ' is found by a fresh launch at ' : ' starts from a fresh launch at ') + after.launch.selected : null;
  return { status: 'changed', summary: outcome?.summary ?? launchedAt ?? operation + ' verified by a fresh detection', records, after, ...(outcome?.detail ? { detail: outcome.detail } : {}) };
}

// The cells an adapter's declarations imply on each OS before any evidence: a closed operation
// (unsupported, not-applicable) is that status with its reason; an operation only a person can
// take stays unverified with the reason why. Routes are left to the adapter's receipts.
export function declaredCells(adapter) {
  const cells = [];
  for (const operation of Object.keys(adapter.operations)) {
    for (const [os, platform] of Object.entries({ windows: 'win32', macos: 'darwin', linux: 'linux' })) {
      const d = declarationFor(adapter, operation, platform);
      if (!d.supported) cells.push({ adapter: adapter.id, os, arch: '*', operation, status: d.kind === 'not-applicable' ? 'not-applicable' : 'unsupported', reason: d.reason, source: d.source });
      else if (d.userAction || d.userConsent) cells.push({ adapter: adapter.id, os, arch: '*', operation, status: 'unverified', reason: (d.userAction ? 'the person signs in themselves; agenv reports needs-auth and stores no credential: ' : 'only the person can take this step; agenv reports needs-consent: ') + d.instruction, source: d.source });
    }
  }
  return cells;
}

// The state an action is planned against: what detection saw, reduced to the facts the
// operation depends on, so a copy installed or replaced after planning is a conflict.
export function toolState(observation) {
  return digest({ installed: observation?.installed ?? null, executable: observation?.executable ?? null, version: observation?.route?.version ?? null, realPath: observation?.route?.realPath ?? null });
}

// The executor's view of one adapter bound to a context.
export function executorAdapter(adapter, ctx) {
  return {
    idempotent: Object.fromEntries(Object.entries(adapter.operations).map(([k, v]) => [k, v.every((d) => d.idempotent === true)])),
    async observe(keys) {
      const state = toolState(await adapter.detect(ctx));
      // A settings key is judged by the configure route at plan time (satisfied), so only the
      // package carries the detected state.
      return Object.fromEntries(keys.map((k) => [k, k.startsWith('config:') ? null : state]));
    },
    async apply(action) {
      const out = await applyOperation(adapter, action.operation, ctx, action.inputs);
      const evidence = out.records?.filter((r) => r.executable).map((r) => ({ kind: 'command', summary: r.executable + ' ' + r.args.join(' ') + ' -> ' + (r.exit ?? r.error) })) ?? [];
      // The cause code leads the summary, so a report says why (launch-failed, privilege-denied)
      // without parsing prose.
      const summary = (out.status !== 'changed' && out.code && !String(out.summary).startsWith(out.code) ? out.code + ': ' : '') + out.summary;
      return { status: out.status, summary, evidence, observations: { installed: out.status === 'changed' ? true : null, executable: out.launch?.status === 'satisfied' ? true : null }, changedResources: out.status === 'changed' ? action.resourceKeys : [] };
    },
  };
}

// Which tools a profile's load must install or update, with every prerequisite a selected tool
// needs and nothing else: a missing prerequisite becomes its own action the tool waits for, and
// one already present adds nothing. Each entry carries the preflight, so a blocker is in the
// plan, with its reason, before anything runs.
export async function planTools({ registry, profile, inventory, ctx }) {
  const observed = new Map((inventory?.tools ?? []).map((t) => [t.id, t]));
  const detect = async (id) => {
    // A detection that failed says nothing about the machine; it is kept as the failure, so no
    // install is planned over a copy that may be there.
    if (!observed.has(id)) observed.set(id, await registry.get(id).detect(ctx).catch((e) => ({ probeFailed: e.message ?? String(e) })));
    return observed.get(id);
  };
  const pins = new Map((profile.tools ?? []).map((t) => [t.id, t.version]));
  const entries = new Map();
  const visit = async (id, version, neededBy) => {
    if (entries.has(id)) { if (neededBy) entries.get(id).neededBy.push(neededBy); return entries.get(id); }
    const adapter = registry.get(id);
    const seen = adapter ? await detect(id) : observed.get(id);
    const entry = { id, version, neededBy: neededBy ? [neededBy] : [], after: [], state: toolState(seen), operation: null, preflight: null };
    entries.set(id, entry);
    if (seen?.probeFailed) {
      entry.operation = 'install';
      entry.preflight = { status: 'blocked', blocked: { status: 'failed', code: 'probe-failed', reason: 'could not tell whether ' + id + ' is installed: ' + seen.probeFailed }, permissions: [], requires: [] };
      return entry;
    }
    if (!adapter?.lifecycle) {
      // A tool with detection only: missing means an install no adapter can run yet, planned as
      // blocked with that reason so the rest of the load still runs.
      entry.operation = seen?.installed ? null : 'install';
      if (entry.operation) entry.preflight = { status: 'blocked', blocked: { status: 'unsupported', code: 'no-install-adapter', reason: id + ' has no install route in agenv yet; install it yourself and load again' }, permissions: [], requires: [] };
      return entry;
    }
    // A prerequisite present at any version satisfies the tool that needs it; only a version the
    // profile itself pins turns a present copy into an update.
    if (!seen?.installed) entry.operation = 'install';
    else if (pins.has(id) && version && !versionMatches(seen.route?.version, version)) entry.operation = 'update';
    if (!entry.operation) return entry;
    // A prerequisite neither the profile nor its adapter pins cannot be installed at an exact
    // version: it is blocked with the reason, and what needs it waits behind it.
    if (!version) {
      entry.preflight = { status: 'blocked', blocked: { status: 'unsupported', code: 'unpinned', reason: id + (neededBy ? ' is needed by ' + neededBy + ', but' : '') + ' neither the profile nor agenv names a version of it; pin it in the profile' }, permissions: [], requires: [] };
      return entry;
    }
    entry.preflight = await preflight(adapter, entry.operation, ctx, { version }, seen);
    for (const dep of entry.preflight.requires ?? []) {
      const d = await visit(dep, pins.get(dep) ?? registry.get(dep)?.defaultVersion ?? null, id);
      if (d.operation) entry.after.push(dep);
    }
    return entry;
  };
    for (const t of profile.tools ?? []) await visit(t.id, t.version, null);
  // A soft order: a tool runs after another this load really installs, and nothing is added for it.
  for (const e of entries.values()) {
    for (const id of e.preflight?.route?.orderAfter ?? []) {
      const d = entries.get(id);
      if (d?.operation && d.preflight?.status !== 'blocked' && !e.after.includes(id)) e.after.push(id);
    }
  }
  // A tool waiting on a blocked prerequisite is blocked behind it, not failed when it runs.
  for (let changed = true; changed; ) {
    changed = false;
    for (const e of entries.values()) {
      if (e.preflight?.status === 'blocked') continue;
      const dep = e.after.map((a) => entries.get(a)).find((d) => d?.preflight?.status === 'blocked');
      if (dep) { e.preflight = { ...(e.preflight ?? {}), status: 'blocked', blocked: { status: dep.preflight.blocked.status, code: 'blocked-behind', reason: 'waits for ' + dep.id + ', which is blocked: ' + dep.preflight.blocked.reason } }; changed = true; }
    }
  }
  // Settings a profile gives a selected tool become its configure action when the adapter has a
  // configure route here that can say whether the machine already holds them; settings an adapter
  // leaves to profile files (notApplicable) are the files adapter's.
  const configures = [];
  for (const t of profile.tools ?? []) {
    const inputs = profile.settings?.[t.id];
    const adapter = registry.get(t.id);
    if (!inputs || !adapter?.lifecycle) continue;
    const decl = declarationFor(adapter, 'configure', ctx.platform);
    if (!decl.supported || decl.kind !== 'route' || typeof decl.satisfied !== 'function') continue;
    const seen = await detect(t.id);
    const tool = entries.get(t.id);
    if (!tool?.operation && seen?.installed && (await decl.satisfied(seen, { ...inputs, version: t.version }, ctx))) continue;
    const entry = { id: t.id, key: t.id + ':configure', version: t.version, inputs, neededBy: [], after: tool?.operation ? [t.id] : [], state: toolState(seen), operation: 'configure', preflight: null };
    entry.preflight = await preflight(adapter, 'configure', ctx, { ...inputs, version: t.version }, seen?.installed || tool?.operation ? { ...seen, installed: true } : seen);
    configures.push(entry);
  }
  return [...[...entries.values()].filter((e) => e.operation), ...configures].sort((a, b) => a.id.localeCompare(b.id) || (a.operation === 'configure') - (b.operation === 'configure'));
}

