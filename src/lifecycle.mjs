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
import { mkdirSync } from 'node:fs';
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
export function route({ os: oses, plan, permissions = [], requires = [], source, idempotent = false, manager = null, managerHint = null, owner = null, pin = 'exact', available = null, installRoot = null, integrity = null }) {
  if (!Array.isArray(oses) || !oses.length) throw new Error('a route names the OSes it applies to');
  if (typeof plan !== 'function') throw new Error('a route needs plan()');
  if (!source) throw new Error('a route cites its official source');
  if (!PIN_MODES.includes(pin)) throw new Error('pin is one of ' + PIN_MODES.join(', '));
  if (pin === 'prefix' && typeof available !== 'function') throw new Error('a prefix-pinned route reports the version its manager offers through available()');
  return Object.freeze({ supported: true, os: [...oses], plan, permissions: [...permissions], requires: [...requires], source, idempotent, manager, managerHint, owner, pin, available, installRoot, integrity });
}

export function unsupported(reason, source) {
  if (!reason || !source) throw new Error('an unsupported operation names its reason and source');
  return Object.freeze({ supported: false, reason, source });
}

// Authentication is the person's own step with the provider; the adapter says how to start it and
// never stores or copies a credential.
export function userAuth({ instruction, source, probe = null }) {
  return Object.freeze({ supported: true, userAction: true, os: ['windows', 'macos', 'linux'], instruction, source, probe, permissions: [], requires: [], plan: () => [] });
}

const asList = (decl) => (Array.isArray(decl) ? decl : [decl]);

export function lifecycleAdapter({ id, detect, commands, parseVersion = null, operations, sources, capabilities = [], surface = 'cli', exclusive = [], defaultVersion = null }) {
  for (const op of OPERATIONS) if (op !== 'detect' && !operations[op]) throw new Error(id + ' leaves ' + op + ' undeclared; declare a route or unsupported');
  for (const op of Object.keys(operations)) if (!OPERATIONS.includes(op) || op === 'detect') throw new Error(id + ' declares unknown operation ' + op);
  if (!Array.isArray(commands) || !commands.length) throw new Error(id + ' names no command a fresh launch must find');
  const ops = Object.fromEntries(Object.entries(operations).map(([k, v]) => [k, Object.freeze(asList(v))]));
  const base = defineAdapter({ id, detect, capabilities });
  return Object.freeze({ ...base, lifecycle: true, commands: [...commands], parseVersion, surface, sources: [...sources], operations: Object.freeze(ops), exclusive: [...exclusive], defaultVersion });
}

// The declaration that applies on this OS: the first route naming it, else the reason none does.
export function declarationFor(adapter, operation, platform) {
  const where = osOf(platform);
  const list = adapter.operations[operation];
  if (!list) return { supported: false, reason: 'operation ' + operation + ' is not declared', source: null };
  const hit = list.find((d) => d.supported && d.os.includes(where));
  if (hit) return hit;
  const declined = list.find((d) => !d.supported);
  if (declined) return declined;
  return { supported: false, reason: adapter.id + ' ' + operation + ' has no official route on ' + where, source: list[0]?.source ?? null };
}

// A pin matches a version it equals or prefixes at a component boundary: 2.47 matches 2.47.1.
export function versionMatches(version, pin) {
  if (!version || !pin) return false;
  return version === pin || version.startsWith(pin + '.') || version.startsWith(pin + '-');
}

// What an operation would do on this platform, without doing it or reading anything.
export function planOperation(adapter, operation, ctx, inputs = {}) {
  const decl = declarationFor(adapter, operation, ctx.platform);
  if (!decl.supported) return { status: 'unsupported', reason: decl.reason, source: decl.source };
  if (decl.userAction) return { status: 'needs-auth', reason: decl.instruction, source: decl.source, steps: [] };
  const steps = decl.plan(ctx, inputs);
  for (const s of steps) {
    if (s.run && (!Array.isArray(s.run) || !s.run.length || s.run.some((a) => typeof a !== 'string'))) throw new LifecycleError('bad-step', adapter.id + ' produced a run step that is not an argument array');
    if ((s.script || s.fetch) && !/^[0-9a-f]{64}$/.test((s.script ?? s.fetch).sha256 ?? '')) throw new LifecycleError('missing-digest', adapter.id + ' would fetch bytes without their sha256');
  }
  return { status: 'planned', route: decl, steps, permissions: decl.permissions, requires: decl.requires, source: decl.source };
}

const blocked = (status, code, reason, source = null, extra = {}) => ({ status: 'blocked', blocked: { status, code, reason }, source, ...extra });

// Everything that would stop the operation, read before anything changes. observation is the
// adapter's detection on this machine.
export async function preflight(adapter, operation, ctx, inputs = {}, observation = null) {
  let planned;
  try { planned = planOperation(adapter, operation, ctx, inputs); }
  catch (e) { return blocked(e.status ?? 'failed', e.code ?? 'bad-route', e.message); }
  if (planned.status === 'unsupported') return blocked('unsupported', 'unsupported', planned.reason, planned.source);
  if (planned.status === 'needs-auth') return blocked('needs-auth', 'user-auth', planned.reason, planned.source);
  const r = planned.route;
  const facts = { permissions: r.permissions, requires: r.requires, source: r.source, installRoot: r.installRoot, integrity: r.integrity, pin: r.pin };
  if (r.manager) {
    const found = await whichAll(r.manager, { env: ctx.env ?? process.env, platform: ctx.platform });
    if (!found.length) return blocked('failed', 'missing-manager', r.manager + ' is not on PATH, and ' + adapter.id + ' ' + operation + ' on ' + osOf(ctx.platform) + ' goes through it' + (r.managerHint ? '; ' + r.managerHint : ''), r.source, facts);
  }
  if (['install', 'update', 'repair'].includes(operation) && observation?.installed) {
    const owner = observation.route?.manager ?? null;
    if (r.owner && owner !== r.owner) {
      const where = observation.route?.realPath ?? 'PATH';
      return blocked('conflict', 'foreign-install', adapter.id + ' ' + (observation.route?.version ?? '') + ' at ' + where + ' was installed by ' + (owner ?? 'an installer agenv does not recognise') + '; agenv will not change a copy another installer owns or add a second beside it, so update or remove it there first', r.source, facts);
    }
  }
  if (r.pin === 'prefix') {
    const offered = await r.available(ctx, inputs).catch(() => null);
    if (!versionMatches(offered, inputs.version)) return blocked('unsupported', 'unpinnable', r.manager + ' offers ' + adapter.id + ' ' + (offered ?? 'no version') + ' and cannot install ' + inputs.version + '; pin a version it offers', r.source, facts);
  }
  return { status: 'planned', steps: planned.steps, ...facts };
}

const PRIVILEGE = /access is denied|permission denied|requires elevation|administrator|are you root|a password is required|0x80070005|EACCES|EPERM/i;

async function resolveCommand(command, ctx) {
  if (path.isAbsolute(command)) return command;
  const found = await whichAll(command, { env: ctx.env ?? process.env, platform: ctx.platform });
  if (!found.length) throw new LifecycleError('command-missing', command + ' is not on PATH');
  return found[0];
}

const SHELLS = {
  sh: (file) => ['/bin/sh', [file]],
  bash: (file) => ['/bin/bash', [file]],
  powershell: (file) => [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]],
};

const fill = (args, vars) => args.map((a) => a.replace(/\{([a-z]+)\}/g, (m, k) => (k in vars ? vars[k] : m)));

async function addToPath(dir, ctx) {
  if (ctx.addToPath) return ctx.addToPath(dir);
  if (ctx.platform === 'win32') {
    const { planPath, readPath, writePath } = await import('./platform/windows-path.mjs');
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
      vars[s.fetch.as ?? 'file'] = got.path;
      records.push({ fetched: s.fetch.url, sha256: got.sha256 });
      continue;
    }
    if (s.mkdir) { mkdirSync(s.mkdir, { recursive: true }); records.push({ mkdir: s.mkdir }); continue; }
    if (s.pathAdd) { records.push({ pathAdd: s.pathAdd, ...(await addToPath(s.pathAdd, ctx)) }); continue; }
    let exe;
    let args;
    if (s.run) {
      const launch = await launchCommand(await resolveCommand(s.run[0], ctx), fill(s.run.slice(1), vars), ctx);
      if (launch.ambiguity) throw new LifecycleError('batch-shim', launch.ambiguity.detail);
      ({ executable: exe, args } = launch);
    } else if (s.script) {
      const got = await download({ url: s.script.url, sha256: s.script.sha256, cacheDir: ctx.cacheDir ?? path.join(os.tmpdir(), 'agenv-downloads'), fetchImpl: ctx.fetchImpl });
      [exe, args] = SHELLS[s.script.shell](got.path);
      args = [...args, ...(s.script.args ?? [])];
    } else throw new LifecycleError('bad-step', 'unknown step ' + JSON.stringify(s));
    const r = await run({ executable: exe, args, env: { ...(ctx.env ?? process.env), ...(s.env ?? {}) }, timeoutMs: s.timeoutMs ?? timeoutMs, cwd: ctx.cwd });
    records.push({ executable: exe, args, exit: r.exit, status: r.status, error: r.error, stdout: r.stdout.sha256, stderr: r.stderr.sha256 });
    if (r.status !== 'satisfied') {
      const tail = (r.stderr.text || r.stdout.text).slice(-400);
      const code = PRIVILEGE.test(tail) ? 'privilege-denied' : 'step-failed';
      throw Object.assign(new LifecycleError(code, path.basename(exe) + ' exited ' + (r.exit ?? r.error) + (code === 'privilege-denied' ? ' without the rights it needs' : '') + ': ' + tail.trim()), { records });
    }
  }
  return records;
}

// What a new terminal or shortcut would start for command: Windows reads PATH from the registry
// through a task in the user's desktop session, POSIX starts a login shell with a cleared
// environment. A status of unverified means no such launch could be observed.
export async function freshLaunch(ctx, command) {
  if (ctx.freshLaunch) return ctx.freshLaunch(command);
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
  let records;
  try { records = await runSteps(ready.steps, ctx); }
  catch (e) { return { status: 'failed', code: e.code, summary: (e.code ? e.code + ': ' : '') + e.message, records: e.records ?? [] }; }
  if (operation === 'uninstall') {
    const after = await adapter.detect(ctx);
    return after.installed === false ? { status: 'changed', summary: adapter.id + ' is no longer found', records } : { status: 'failed', code: 'still-installed', summary: 'uninstall ran but ' + adapter.id + ' is still found', records };
  }
  if (!['install', 'update', 'repair'].includes(operation)) return { status: 'changed', summary: operation + ' done', records };
  const launch = await freshLaunch(ctx, adapter.commands[0]);
  if (launch.status !== 'satisfied') return { status: 'failed', code: launch.status === 'unverified' ? 'launch-unverified' : 'launch-failed', summary: operation + ' ran, but ' + launch.reason, records, launch };
  const version = versionOf(adapter, launch.versionText);
  if (inputs.version && !versionMatches(version, inputs.version)) return { status: 'failed', code: 'version-mismatch', summary: 'a fresh launch starts ' + adapter.id + ' ' + (version ?? 'of unknown version') + ' from ' + launch.selected + ', not ' + inputs.version, records, launch };
  return { status: 'changed', summary: adapter.id + ' ' + version + ' starts from a fresh launch at ' + launch.selected, records, launch: { ...launch, version } };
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
      return Object.fromEntries(keys.map((k) => [k, state]));
    },
    async apply(action) {
      const out = await applyOperation(adapter, action.operation, ctx, action.inputs);
      const evidence = out.records?.filter((r) => r.executable).map((r) => ({ kind: 'command', summary: path.basename(r.executable) + ' ' + r.args.join(' ') + ' -> ' + (r.exit ?? r.error) })) ?? [];
      return { status: out.status, summary: out.summary, evidence, observations: { installed: out.status === 'changed' ? true : null, executable: out.launch?.status === 'satisfied' ? true : null }, changedResources: out.status === 'changed' ? action.resourceKeys : [] };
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
    if (!observed.has(id)) observed.set(id, await registry.get(id).detect(ctx).catch(() => null));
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
    if (!adapter?.lifecycle) {
      // A tool with detection only: missing means an install no adapter can run yet.
      entry.operation = seen?.installed ? null : 'install';
      return entry;
    }
    if (!seen?.installed) entry.operation = 'install';
    else if (version && !versionMatches(seen.route?.version, version)) entry.operation = 'update';
    if (!entry.operation) return entry;
    entry.preflight = await preflight(adapter, entry.operation, ctx, { version }, seen);
    for (const dep of entry.preflight.requires ?? []) {
      const d = await visit(dep, pins.get(dep) ?? registry.get(dep)?.defaultVersion ?? null, id);
      if (d.operation) entry.after.push(dep);
    }
    return entry;
  };
  for (const t of profile.tools ?? []) await visit(t.id, t.version, null);
  return [...entries.values()].filter((e) => e.operation).sort((a, b) => a.id.localeCompare(b.id));
}

