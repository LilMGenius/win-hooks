// win-hooks (plugins/win-hooks in this repository), an optional Windows repair for Claude Code
// and Codex plugin hooks. agenv calls its published CLI (@lilmgenius/win-hooks, whose package
// declares os win32) and registers the plugin this repository ships. Nothing installs or activates it unless a
// profile names it: a lifecycle adapter runs only for a tool a profile selects, and registering
// its plugin with a host is a separate configure action that names the hosts. Its version is
// pinned on its own, apart from the hosts it repairs. On macOS and Linux every cell is
// unsupported with the reason the project gives: hooks already run natively there.
//   install, update  npm install -g @lilmgenius/win-hooks@<pin>, after node, which brings npm
//   configure        registers the plugin with each named host through that host's own commands
//                    (the routes the README documents), from this repository's main on both hosts
//   repair           win-hooks patch <host>: report, repair what is not healthy, prove the result
//   detect           the CLI's version from its package.json and win-hooks status, which changes nothing
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { launchCommand, whichAll } from '../../src/adapters.mjs';
import { freshWhich, lifecycleAdapter, notApplicable, route, unsupported, versionMatches } from '../../src/lifecycle.mjs';
import { probe, run } from '../../src/runtime.mjs';

export const PACKAGE = '@lilmgenius/win-hooks';
export const REPO = 'LilMGenius/show-me-the-env';
// The plugin and the marketplace it ships in are both named show-me-the-env, as the founder ruled on 2026-12-03
// when win-hooks became this repository; win-hooks@win-hooks was the name before.
export const PLUGIN = 'show-me-the-env@show-me-the-env';
// An install made under the earlier name runs the same plugin, and the Claude Code marketplace still lists it.
const LEGACY_PLUGIN = 'win-hooks@win-hooks';
export const SOURCES = Object.freeze({ readme: 'https://github.com/LilMGenius/show-me-the-env/blob/main/plugins/win-hooks/README.md', npm: 'https://www.npmjs.com/package/@lilmgenius/win-hooks' });
export const NOT_WINDOWS = 'win-hooks repairs plugin hooks that cannot run on Windows; on macOS and Linux they run natively, and its package installs on win32 only';
const HOSTS = Object.freeze({ claude: 'claude-code', codex: 'codex' });

// The package.json of the CLI a shim or link starts: <pkg>/bin/win-hooks.mjs -> <pkg>/package.json.
async function packageOf(file) {
  // npm puts three launchers in its global bin; the extensionless one is a shell script, so the
  // batch shim beside it is the one that names the package on Windows.
  if (!/\.(cmd|mjs|js)$/i.test(file) && (await fs.stat(file + '.cmd').then(() => true, () => false))) file += '.cmd';
  let target = file;
  if (/\.cmd$/i.test(file)) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    const m = text.match(/"%(?:dp0|~dp0)%\\([^"]+win-hooks\.mjs)"/i);
    if (m) target = path.join(path.dirname(file), m[1]);
  }
  const real = await fs.realpath(target).catch(() => target);
  try { const pkg = JSON.parse(readFileSync(path.join(path.dirname(path.dirname(real)), 'package.json'), 'utf8')); return pkg.name === PACKAGE ? { version: pkg.version, root: path.dirname(path.dirname(real)) } : null; } catch { return null; }
}

// status prints "# <Host> - N hook file(s) scanned" and then "healthy" or what is not.
export function parseStatus(text) {
  const out = {};
  let host = null;
  for (const line of String(text).split(/\r?\n/)) {
    const h = line.match(/^# (Claude Code|Codex)\b/);
    if (h) { host = h[1] === 'Codex' ? 'codex' : 'claude'; out[host] = { healthy: null }; continue; }
    if (host && out[host].healthy === null && line.trim()) out[host].healthy = /^healthy\b/.test(line.trim());
  }
  return out;
}

export async function detect(ctx) {
  const obs = { id: 'win-hooks', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], hosts: null, activated: activation(ctx) };
  const [file] = await whichAll('win-hooks', { env: ctx.env ?? process.env, platform: ctx.platform });
  if (!file) { obs.executable = false; return obs; }
  const pkg = await packageOf(file);
  obs.installed = true;
  obs.candidates.push({ path: file, realPath: pkg?.root ?? file, manager: 'npm' });
  obs.route = { path: file, realPath: pkg?.root ?? file, manager: pkg ? 'npm' : null, architecture: null, ownership: 'user', version: pkg?.version ?? null };
  if (!pkg) obs.ambiguities.push({ kind: 'unknown-manager', detail: file });
  if (ctx.platform !== 'win32') return obs;
  const launch = await launchCommand(file, ['status'], ctx);
  if (launch.ambiguity) { obs.ambiguities.push(launch.ambiguity); return obs; }
  const r = await probe(ctx.env ?? process.env, (env) => run({ executable: launch.executable, args: launch.args, env: { ...env, USERPROFILE: ctx.home, HOME: ctx.home }, timeoutMs: 60_000 }));
  obs.executable = r.status === 'satisfied';
  obs.hosts = obs.executable ? parseStatus(r.stdout.text) : null;
  if (!obs.executable) obs.ambiguities.push({ kind: 'not-executable', detail: r.error ?? 'exit ' + r.exit });
  return obs;
}

const ONLY_WINDOWS = (op) => unsupported(NOT_WINDOWS, SOURCES.readme, { os: ['macos', 'linux'] });

// Whether each host has the plugin switched on, read from the files the host itself reads:
// enabledPlugins in ~/.claude/settings.json and the [plugins."show-me-the-env@show-me-the-env"] table in
// Codex config.toml, or the win-hooks@win-hooks entries an install under the earlier name made, so a
// host that has either never gets a second copy. Nothing else in either file is read.
export function activation(ctx) {
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? '';
  // A settings file that is missing means the host never enabled the plugin; one that exists and
  // cannot be read or parsed is an error with its cause, so detection never reports a silent "off".
  const present = (file) => { try { return readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
  const settings = present(path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'));
  const claude = settings !== null && [PLUGIN, LEGACY_PLUGIN].some((id) => JSON.parse(settings).enabledPlugins?.[id] === true);
  let codex = false;
  const toml = present(path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'));
  if (toml !== null) {
    let table = null;
    for (const raw of toml.split(/\r?\n/)) {
      const line = raw.trim();
      const h = line.match(/^\[(.+)\]$/);
      if (h) { table = h[1]; continue; }
      if ([PLUGIN, LEGACY_PLUGIN].some((id) => table === 'plugins."' + id + '"') && /^enabled\s*=\s*true\b/.test(line)) codex = true;
    }
  }
  return { claude, codex };
}

const activated = (obs, { hosts = [] }) => hosts.every((h) => obs?.activated?.[h] === true);

async function npmApply(ctx, { version }, { runSteps }) {
  return { records: await runSteps([{ run: ['npm', 'install', '-g', PACKAGE + '@' + version] }], ctx) };
}

// A fresh launch must find win-hooks at the pinned release. It is found, not started: run with no
// command, win-hooks heals every host, and a version check must change nothing.
async function installed(after, { version }, ctx) {
  const found = await freshWhich('win-hooks', ctx).catch(() => null);
  if (!found) return false;
  after.launch = { selected: found, foundOnly: true, version: (await packageOf(found))?.version ?? null };
  return versionMatches(after.launch.version, version);
}

const npm = route({ os: ['windows'], manager: 'npm', managerFrom: 'node', requires: ['node'], owner: 'npm', pin: 'exact', permissions: ['network'], installRoot: "npm's global prefix (%APPDATA%\\npm), for this user", integrity: 'npm checks the package tarball against the registry integrity hash', source: SOURCES.npm, plan: () => [], apply: npmApply, verify: installed });

// The host commands that register the plugin, as the README gives them. Both hosts follow this
// repository's main, where the plugin ships from plugins/win-hooks: the tags of the win-hooks
// releases went away when win-hooks became this repository, so a Codex ref would name nothing.
export function activationSteps(hosts) {
  const steps = [];
  for (const host of hosts) {
    if (!HOSTS[host]) throw new Error('win-hooks repairs claude and codex only, not ' + host);
    if (host === 'claude') steps.push({ run: ['claude', 'plugin', 'marketplace', 'add', REPO] }, { run: ['claude', 'plugin', 'install', PLUGIN] });
    else steps.push({ run: ['codex', 'plugin', 'marketplace', 'add', REPO] }, { run: ['codex', 'plugin', 'add', PLUGIN] });
  }
  return steps;
}

// Activation needs the hosts named: an empty list registers nothing, so selecting the tool alone
// never changes a host's plugins.
async function activateApply(ctx, { hosts = [] }, { runSteps }) {
  if (!hosts.length) return { status: 'satisfied', summary: 'no host named for win-hooks activation; nothing registered', records: [] };
  return { records: await runSteps(activationSteps(hosts), ctx), detail: { hosts } };
}

const activate = route({ os: ['windows'], requires: ['win-hooks'], permissions: ['network', 'write-home'], installRoot: 'each named host plugin directory', integrity: "each host fetches the marketplace from GitHub at this repository's main", source: SOURCES.readme, plan: () => [], apply: activateApply, satisfied: activated, verify: (after, inputs) => activated(after, inputs) });

async function patchApply(ctx, { hosts = Object.keys(HOSTS) }, { runSteps }) {
  return { records: await runSteps([{ run: ['win-hooks', 'patch', ...hosts] }], ctx) };
}
const patch = route({ os: ['windows'], permissions: ['write-home'], idempotent: true, source: SOURCES.readme, plan: () => [], apply: patchApply, verify: (after) => after.hosts !== null && Object.values(after.hosts).every((h) => h.healthy === true) });

export const adapters = [
  lifecycleAdapter({
    id: 'win-hooks',
    surface: 'augmentation',
    commands: ['win-hooks'],
    versionArgs: ['status'],
    detect,
    sources: Object.values(SOURCES),
    operations: {
      install: [npm, ONLY_WINDOWS()],
      update: [npm, ONLY_WINDOWS()],
      configure: [activate, ONLY_WINDOWS()],
      repair: [patch, ONLY_WINDOWS()],
      auth: notApplicable('win-hooks holds no account', SOURCES.readme),
      service: notApplicable('win-hooks runs from the hosts own session hooks, not as a service agenv manages', SOURCES.readme),
      uninstall: [unsupported('agenv does not remove win-hooks; npm uninstall -g and the hosts plugin remove commands do', SOURCES.readme, { os: ['windows'] }), ONLY_WINDOWS()],
    },
  }),
];

