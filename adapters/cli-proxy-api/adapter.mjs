// CLIProxyAPI (router-for-me/CLIProxyAPI, MIT) as an owned, versioned install behind one stable
// startup entry. Each release is extracted into its own version directory from the archive the
// release publishes with checksums.txt, named CLIProxyAPI_<version>_<os>_<arch> as
// scripts/maintain.ps1 already resolves it; the registered entry (src/platform/startup.mjs) runs a
// shim that reads a pointer, so an update changes the pointer and the next launch and never the
// registration. The selected config is passed with -config and never written here: it is profile
// data that load restores. A port another process holds is reported with that process and left alone.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { whichAll } from '../../src/adapters.mjs';
import { probe, run } from '../../src/runtime.mjs';
import { classifyStop, commands, definition, killCommand, layout, ownedName, ownedProcesses, parseProcessList, processListCommand, reconcileVersion, shimText } from '../../src/platform/startup.mjs';
import { lifecycleAdapter, notApplicable, osOf, route, runArgv, userAuth } from '../../src/lifecycle.mjs';
import { isOwnHome, underTemp } from '../../src/platform/own-user.mjs';
import { powershellProbe, readIfPresent } from '../probes.mjs';

export const ID = 'cli-proxy-api';
export const NAME = ownedName(ID);
export const REPO = 'router-for-me/CLIProxyAPI';
export const SOURCES = Object.freeze({
  releases: 'https://github.com/router-for-me/CLIProxyAPI/releases',
  quickStart: 'https://help.router-for.me/introduction/quick-start',
  configExample: 'https://github.com/router-for-me/CLIProxyAPI/blob/main/config.example.yaml',
  readme: 'https://github.com/router-for-me/CLIProxyAPI/blob/main/README.md',
});
export const DEFAULT_PORT = 8317;

const RELEASE_OS = { windows: 'windows', linux: 'linux', macos: 'darwin' };
const RELEASE_ARCH = { x64: 'amd64', arm64: 'aarch64' };

export function assetName(version, platform, arch) {
  const o = RELEASE_OS[osOf(platform)];
  const a = RELEASE_ARCH[arch];
  if (!o || !a) return null;
  return 'CLIProxyAPI_' + version + '_' + o + '_' + a + (o === 'windows' ? '.zip' : '.tar.gz');
}

export function parseChecksums(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
    if (m) out[m[2]] = m[1];
  }
  return out;
}

// Versions are resolved before a plan is approved: the latest tag is read from the releases/latest
// redirect (no REST API quota) and the digest from that release's own checksums.txt.
async function resolveRelease({ platform, arch, tag = null, fetchImpl = fetch }) {
  if (!tag) {
    const res = await fetchImpl('https://github.com/' + REPO + '/releases/latest', { redirect: 'manual' });
    const loc = res.headers.get('location') ?? '';
    tag = loc.match(/\/releases\/tag\/([^/?#]+)/)?.[1] ?? null;
    if (!tag) throw new Error('releases/latest did not redirect to a tag (status ' + res.status + ')');
  }
  const version = tag.replace(/^v/, '');
  const file = assetName(version, platform, arch);
  if (!file) throw new Error('CLIProxyAPI publishes no release asset for ' + osOf(platform) + ' ' + arch);
  const base = 'https://github.com/' + REPO + '/releases/download/' + tag + '/';
  const sums = await fetchImpl(base + 'checksums.txt');
  if (!sums.ok) throw new Error('checksums.txt answered ' + sums.status);
  const sha256 = parseChecksums(await sums.text())[file];
  if (!sha256) throw new Error(file + ' is not listed in checksums.txt of ' + tag);
  return { version, download: { url: base + file, sha256, file } };
}

const exeName = (platform) => (platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api');
const tarPath = (platform) => (platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar');
// The owned root a caller names, else the agenv tools folder in the home, so a profile that pins
// only a version (load passes no installRoot) still has one place for versions, pointer and shim.
const rootOf = (ctx) => ctx.installRoot ?? (ctx.home ? path.join(ctx.home, '.local', 'share', 'agenv', 'tools', ID) : null);
export const layoutFor = (ctx) => layout({ root: rootOf(ctx), name: NAME, platform: ctx.platform });

// The selected config when the caller names none: the file the profile restores under
// CLI_PROXY_API_HOME, else the default home the binary itself reads.
function defaultConfig(ctx) {
  const env = ctx.env ?? process.env;
  return env.CLI_PROXY_API_HOME ? path.join(env.CLI_PROXY_API_HOME, 'config.yaml') : path.join(ctx.home, '.cli-proxy-api', 'config.yaml');
}

// The launcher a version directory carries. It starts the binary as a child rather than exec'ing
// it, so the owner flag the shim passes stays on the parent's command line and stop can find the tree.
export function launcherText(platform, config) {
  if (/["\r\n]/.test(config) || (platform !== 'win32' && config.includes("'"))) throw new Error('config path holds a quote or newline: ' + config);
  if (platform === 'win32') return ['@echo off', '"%~dp0' + exeName(platform) + '" -config "' + config + '"', ''].join('\r\n');
  return ['#!/bin/sh', '"$(dirname "$0")/' + exeName(platform) + "\" -config '" + config + "'", ''].join('\n');
}

export function configPort(text) {
  // v8 layout nests port under server:; the legacy layout has it at the top level.
  const nested = String(text).match(/^server:\s*$[\s\S]*?^\s+port:\s*(\d+)/m);
  const flat = String(text).match(/^port:\s*(\d+)/m);
  return Number((nested ?? flat)?.[1] ?? DEFAULT_PORT);
}

const VERSION = /CLIProxyAPI Version:\s*([0-9][^,\s]*)/;

async function versionOf(exe, ctx) {
  const r = await probe(ctx.env ?? process.env, (env) => run({ executable: exe, args: ['-h'], env, timeoutMs: 15_000 }));
  return { executable: r.status === 'satisfied', version: (r.stdout.text + r.stderr.text).match(VERSION)?.[1] ?? null };
}

export function ownedVersions(ctx) {
  const l = layoutFor(ctx);
  const names = readIfPresent(() => readdirSync(l.versionsDir, { withFileTypes: true }), []).filter((d) => d.isDirectory()).map((d) => d.name);
  return names.sort().map((version) => ({ version, executable: existsSync(path.join(l.versionsDir, version, exeName(ctx.platform))) && existsSync(path.join(l.versionsDir, version, l.executable)) }));
}

export function readPointer(ctx) {
  return readIfPresent(() => readFileSync(layoutFor(ctx).pointer, 'utf8'), '').trim() || null;
}

export async function detect(ctx) {
  const obs = { id: ID, installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], owned: null };
  for (const p of await whichAll('cli-proxy-api', { env: ctx.env ?? process.env, platform: ctx.platform })) obs.candidates.push({ path: p, owned: false });
  if (rootOf(ctx)) {
    const l = layoutFor(ctx);
    const pointer = readPointer(ctx);
    const versions = ownedVersions(ctx);
    obs.owned = { root: rootOf(ctx), pointer, versions, shim: existsSync(l.shim) };
    if (pointer && !versions.some((v) => v.version === pointer && v.executable)) obs.ambiguities.push({ kind: 'stale-pointer', detail: pointer });
    const current = versions.find((v) => v.version === pointer && v.executable);
    if (current) {
      const exe = path.join(l.versionsDir, current.version, exeName(ctx.platform));
      const v = await versionOf(exe, ctx);
      obs.route = { path: exe, realPath: exe, manager: 'agenv', ownership: 'user', version: v.version, architecture: null };
      obs.executable = v.executable;
      if (v.version && v.version !== current.version) obs.ambiguities.push({ kind: 'version-mismatch', detail: { directory: current.version, reported: v.version } });
    }
    obs.installed = versions.length > 0;
  }
  if (!obs.route && obs.candidates.length) {
    const v = await versionOf(obs.candidates[0].path, ctx);
    obs.installed = true;
    obs.executable = v.executable;
    obs.route = { path: obs.candidates[0].path, realPath: obs.candidates[0].path, manager: null, ownership: null, version: v.version, architecture: null };
  }
  if (obs.executable === null) obs.executable = false;
  return obs;
}

function installSteps(ctx, inputs) {
  const root = rootOf(ctx);
  if (!root) throw new Error('cli-proxy-api installs into an owned root; ctx.installRoot or ctx.home is required');
  if (!inputs.version || !inputs.download?.sha256) throw new Error('cli-proxy-api install needs a resolved version and digest');
  if (!inputs.config || !path.isAbsolute(inputs.config)) throw new Error('cli-proxy-api needs the absolute path of the selected config');
  const l = layoutFor(ctx);
  const dir = path.join(l.versionsDir, inputs.version);
  const archive = path.join(root, 'downloads', inputs.download.file);
  return [
    { fetch: { url: inputs.download.url, sha256: inputs.download.sha256, to: archive } },
    { mkdir: { path: dir } },
    { run: [tarPath(ctx.platform), '-xf', archive, '-C', dir] },
    { write: { path: path.join(dir, l.executable), text: launcherText(ctx.platform, inputs.config), mode: 0o755 } },
    { write: { path: l.pointer, text: inputs.version + '\n' } },
    { remove: { path: archive } },
  ];
}

// Default service manager: the platform's own, through the argument arrays startup.mjs defines.
export function systemManager(ctx) {
  const l = layoutFor(ctx);
  const c = commands(ctx.platform, { name: NAME, file: l.definitionFile });
  // Per-user task writes and removals only for the person's own home and never a temp folder.
  const ownTaskTarget = () => {
    if (ctx.platform === 'win32' && (!isOwnHome(ctx.home) || underTemp(l.root))) return false;
    return true;
  };
  return {
    async register() {
      if (!ownTaskTarget()) throw new Error('refusing to register a user task for another home or a temporary action');
      return runArgv(c.register, ctx);
    },
    async start() { return runArgv(c.start, ctx); },
    async query() { return runArgv(c.query, ctx); },
    async unregister() {
      if (!ownTaskTarget()) throw new Error('refusing to unregister a user task for another home or a temporary action');
      return runArgv(c.unregister, ctx);
    },
  };
}

function listenerCommand(platform, port) {
  if (platform === 'win32') {
    const ps = 'Get-NetTCPConnection -State Listen -LocalPort ' + Number(port) + ' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique';
    return [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')];
  }
  if (platform === 'linux') return ['ss', '-Hltnp', 'sport = :' + Number(port)];
  return ['lsof', '-nP', '-iTCP:' + Number(port), '-sTCP:LISTEN', '-t'];
}

// Listening pids for one port; listening:true with no pid means another user's process holds it.
export function parseListener(platform, stdout) {
  const text = String(stdout).trim();
  if (!text) return { listening: false, pids: [] };
  if (platform === 'linux') return { listening: true, pids: [...new Set([...text.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])))] };
  return { listening: true, pids: [...new Set(text.split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number))] };
}

async function listener(ctx, port) {
  const r = await runArgv(listenerCommand(ctx.platform, port), ctx.platform === 'win32' ? powershellProbe(ctx) : ctx, { timeoutMs: 30_000 });
  return parseListener(ctx.platform, r.stdout.text);
}

async function processes(ctx) {
  const r = await runArgv(processListCommand(ctx.platform), ctx.platform === 'win32' ? powershellProbe(ctx) : ctx, { timeoutMs: 30_000 });
  return parseProcessList(ctx.platform, r.stdout.text);
}

// Who holds the port, read before anything starts: an owned tree means already running; anyone
// else is a conflict reported with its pid and command line, never stopped.
export function classifyPort({ listening, pids }, procs, owned) {
  if (!listening) return { state: 'free' };
  if (pids.length && pids.every((p) => owned.includes(p))) return { state: 'owned', pids };
  // A listener started after the process list was read is not anyone's yet; the caller reads again.
  if (pids.some((p) => !procs.some((x) => x.pid === p))) return { state: 'unknown', pids };
  const holders = pids.filter((p) => !owned.includes(p)).map((pid) => ({ pid, args: procs.find((x) => x.pid === pid)?.args ?? null }));
  return { state: 'foreign', holders };
}

// The listener is read first and the process list after it, so every listening pid is in the list.
async function portState(ctx, port, l) {
  for (let i = 0; i < 3; i++) {
    const seen = await listener(ctx, port);
    const procs = await processes(ctx);
    const own = ownedProcesses(procs, { name: NAME, versionsDir: l.versionsDir });
    const state = classifyPort(seen, procs, own.owned);
    if (state.state !== 'unknown') return state;
  }
  return { state: 'foreign', holders: (await listener(ctx, port)).pids.map((pid) => ({ pid, args: null })) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function serviceApply(ctx, inputs, { runSteps }) {
  const l = layoutFor(ctx);
  const manager = () => ctx.serviceManager?.(ctx) ?? systemManager(ctx);
  const want = inputs.state ?? 'running';
  const config = inputs.config;
  const port = inputs.port ?? (config && existsSync(config) ? configPort(readFileSync(config, 'utf8')) : DEFAULT_PORT);
  const records = [];
  const owned = async () => ownedProcesses(await processes(ctx), { name: NAME, versionsDir: l.versionsDir });
  if (want === 'stopped' || want === 'absent') {
    const before = await owned();
    if (before.owned.length) records.push(...(await runSteps([{ run: killCommand(ctx.platform, before.owned), allowFailure: true }], ctx)));
    // macOS has no entry to remove: agenv never registers one there (see the service route).
    if (want === 'absent' && (ctx.serviceManager || ctx.platform !== 'darwin')) { await manager().unregister(); records.push({ unregister: NAME }); }
    const after = await owned();
    const verdict = classifyStop({ ownedAfter: after.owned, external: after.external });
    if (verdict.status === 'conflict') return { status: 'conflict', summary: verdict.reason, detail: verdict, records };
    if (verdict.status === 'failed') return { status: 'failed', summary: verdict.reason, detail: verdict, records };
    // The OS releases a killed listener's port a moment later; a restart waits for it.
    if (before.owned.length) for (let i = 0; i < 20 && (await listener(ctx, port)).listening; i++) await sleep(500);
    return { status: 'changed', records };
  }
  const pointer = readPointer(ctx);
  if (!pointer || !ownedVersions(ctx).some((v) => v.version === pointer && v.executable)) return { status: 'failed', summary: 'no owned version is selected; run install or repair first', records };
  const port0 = await portState(ctx, port, l);
  if (port0.state === 'foreign') return { status: 'conflict', summary: 'port ' + port + ' is held by ' + port0.holders.map((h) => 'pid ' + h.pid + (h.args ? ' (' + h.args.slice(0, 200) + ')' : '')).join(', ') + '; it was left running', detail: { port, ...port0 }, records };
  if (port0.state === 'owned') return { status: 'satisfied', summary: NAME + ' already listens on ' + port, detail: { port, ...port0 }, records };
  const def = definition(ctx.platform, { name: NAME, shim: l.shim, user: inputs.user });
  const shim = Buffer.from(shimText(ctx.platform, l, NAME));
  const same = (file, bytes) => existsSync(file) && readFileSync(file).equals(bytes);
  // An entry already registered from identical files is left as it is (an update or restart
  // never re-registers); anything else is written and handed to the service manager.
  const registered = same(l.shim, shim) && same(l.definitionFile, def.bytes) && (await manager().query()).status === 'satisfied';
  if (!registered) {
    records.push(...(await runSteps([
      { write: { path: l.shim, text: shim, mode: 0o755 } },
      { write: { path: l.definitionFile, text: def.bytes } },
    ], ctx)));
    const reg = await manager().register();
    records.push({ register: NAME, exit: reg.exit });
    if (reg.status !== 'satisfied') return { status: 'failed', summary: 'registering ' + NAME + ' failed: ' + (reg.stderr?.text ?? '').slice(-300), records };
  }
  const st = await manager().start();
  records.push({ start: NAME, exit: st.exit });
  const deadline = Date.now() + (inputs.startTimeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const now = await portState(ctx, port, l);
    if (now.state === 'owned') return { status: 'changed', summary: NAME + ' listens on ' + port + ' from version ' + pointer, detail: { port, version: pointer, pids: now.pids }, records };
    if (now.state === 'foreign') return { status: 'conflict', summary: 'port ' + port + ' was taken by another process while ' + NAME + ' started', detail: { port, ...now }, records };
    await sleep(500);
  }
  return { status: 'failed', summary: NAME + ' did not listen on ' + port + ' within the start deadline', records };
}

async function updateApply(ctx, inputs, { runSteps }) {
  const l = layoutFor(ctx);
  inputs = await resolveInputs(ctx, inputs);
  const records = await runSteps(installSteps(ctx, inputs), ctx);
  // A running owned session keeps the version it started with until it is restarted through the
  // stable entry; only owned processes are stopped, an external one is reported.
  const procs = await processes(ctx);
  const own = ownedProcesses(procs, { name: NAME, versionsDir: l.versionsDir });
  if (own.owned.length && inputs.restart !== false) {
    const stop = await serviceApply(ctx, { ...inputs, state: 'stopped' }, { runSteps });
    records.push(...stop.records);
    if (stop.status !== 'changed') return { status: stop.status, summary: stop.summary, detail: stop.detail, records };
    const start = await serviceApply(ctx, { ...inputs, state: 'running' }, { runSteps });
    records.push(...start.records);
    if (!['changed', 'satisfied'].includes(start.status)) return { status: start.status, summary: start.summary, detail: start.detail, records };
  }
  return { status: 'changed', records };
}

async function repairApply(ctx, inputs, { runSteps }) {
  const r = reconcileVersion({ current: readPointer(ctx) ?? '', versions: ownedVersions(ctx) });
  if (r.status === 'failed') return { status: 'failed', summary: r.reason, records: [] };
  if (r.status === 'satisfied') return { status: 'changed', records: [] };
  const records = await runSteps([{ write: { path: layoutFor(ctx).pointer, text: r.current + '\n' } }], ctx);
  return { status: 'changed', detail: r, records };
}

async function uninstallApply(ctx, inputs, { runSteps }) {
  const stop = await serviceApply(ctx, { ...inputs, state: 'absent' }, { runSteps });
  if (stop.status !== 'changed') return stop;
  const l = layoutFor(ctx);
  // Only what this adapter put in its root goes: version directories, pointer, shim, definition.
  // The selected config and the auth directory are the person's and are never touched.
  const records = [...stop.records, ...(await runSteps([l.versionsDir, l.shim, l.definitionFile, path.join(rootOf(ctx), 'downloads')].map((p) => ({ remove: { path: p } })), ctx))];
  return { status: 'changed', records };
}

const ownedPlatforms = ['windows', 'macos', 'linux'];

export const adapter = lifecycleAdapter({
  id: ID,
  surface: 'service',
  commands: ['cli-proxy-api'],
  sources: Object.values(SOURCES),
  detect,
  operations: {
    install: route({ os: ownedPlatforms, source: SOURCES.releases, permissions: ['write-home', 'network'], plan: planInstall, apply: installApply, verify: (d, i) => d.executable === true && d.route?.version === i.version }),
    update: route({ os: ownedPlatforms, source: SOURCES.releases, permissions: ['write-home', 'network'], plan: planInstall, apply: updateApply, verify: (d, i) => d.executable === true && d.route?.version === i.version }),
    repair: route({ os: ownedPlatforms, source: SOURCES.releases, permissions: ['write-home'], plan: () => [], apply: repairApply, verify: (d) => d.executable === true, idempotent: true }),
    configure: notApplicable('the selected config.yaml is profile data that load restores; every launcher passes it with -config', SOURCES.configExample),
    auth: userAuth({ instruction: 'sign in to each provider yourself with cli-proxy-api -<provider>-login (for example -codex-login); credentials stay in the configured auth-dir and are never copied by agenv', source: SOURCES.readme }),
    service: route({ os: ['windows', 'linux'], source: SOURCES.quickStart, absentReason: 'agenv registers its stable entry through Task Scheduler and systemd user units only; src/platform/startup.mjs has no launchd commands yet', permissions: ['service'], plan: () => [], apply: serviceApply, verify: () => true }),
    uninstall: route({ os: ownedPlatforms, source: SOURCES.releases, permissions: ['write-home', 'service'], plan: () => [], apply: uninstallApply, verify: (d) => (d.owned?.versions.length ?? 0) === 0 }),
  },
});

export const adapters = [adapter];
// A profile pins only { id, version }: the asset and its digest come from that release's own
// checksums.txt, read before anything is written, and the config defaults to the profile's file.
export async function resolveInputs(ctx, inputs) {
  let out = { ...inputs };
  if (!out.download) out = { ...out, ...(await resolveRelease({ platform: ctx.platform, arch: ctx.arch ?? process.arch, tag: 'v' + String(out.version).replace(/^v/, ''), fetchImpl: ctx.fetchImpl })) };
  if (!out.config) out.config = defaultConfig(ctx);
  return out;
}

async function installApply(ctx, inputs, { runSteps }) {
  const full = await resolveInputs(ctx, inputs);
  return { records: await runSteps(installSteps(ctx, full), ctx) };
}

// Planning stays pure: with a resolved download and an owned root the steps are listed; otherwise
// apply resolves them, since the release must be read first.
function planInstall(ctx, inputs) { return inputs.download && inputs.config && ctx.installRoot ? installSteps(ctx, inputs) : []; }

