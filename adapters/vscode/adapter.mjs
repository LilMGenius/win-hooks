// Visual Studio Code as two things a person uses separately: the editor application, and the
// code command a terminal starts. They are separate adapters because either can be present
// without the other (the macOS app does not put code on PATH until asked; a Windows install can be
// left off PATH), and seeing the application never says the command works. Settings and
// extensions stay the person's: they are profile files load writes only when the profile selects
// them. Routes from https://code.visualstudio.com/docs/setup/setup-overview: winget on Windows
// (https://code.visualstudio.com/docs/setup/windows), the Homebrew cask on macOS with the app's
// bin folder put on PATH as https://code.visualstudio.com/docs/setup/mac#_configure-the-path-with-vs-code
// describes, and the snap on Linux (https://code.visualstudio.com/docs/setup/linux#_snap).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { BREW_HINT, WINGET_HINT, archiveRoot, asRoot, brew, brewStable, winget, wingetOffers, windowsTar } from '../../src/managers.mjs';
import { run } from '../../src/runtime.mjs';

const SOURCES = ['https://code.visualstudio.com/docs/setup/windows', 'https://code.visualstudio.com/docs/setup/mac', 'https://code.visualstudio.com/docs/setup/linux'];

// Where each platform's installers put the application, most specific first.
export function appRoots(ctx) {
  const env = ctx.env ?? process.env;
  if (ctx.vscodeRoots) return ctx.vscodeRoots;
  if (ctx.platform === 'win32') return [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'), path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft VS Code'), ...archiveRoots(ctx)].filter(Boolean);
  if (ctx.platform === 'darwin') return [path.join(ctx.home ?? '', 'Applications', 'Visual Studio Code.app', 'Contents'), '/Applications/Visual Studio Code.app/Contents'];
  return ['/snap/code/current/usr/share/code', '/usr/share/code'];
}

// The product version from the application's own package.json; Windows builds since 1.100 keep
// it under a folder named for the commit.
function appPackage(root) {
  const direct = path.join(root, 'resources', 'app', 'package.json');
  const mac = path.join(root, 'Resources', 'app', 'package.json');
  for (const f of [direct, mac]) if (existsSync(f)) return f;
  // A root that is missing or not a folder holds no build; any other read failure is real.
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
  for (const e of entries) {
    const f = path.join(root, e.name, 'resources', 'app', 'package.json');
    if (e.isDirectory() && existsSync(f)) return f;
  }
  return null;
}

function appManager(root, platform) {
  if (platform === 'win32') return 'vendor-installer';
  if (platform === 'darwin') return 'homebrew-cask-or-download';
  return root.startsWith('/snap/') ? 'snap' : 'system-package';
}

// Detecting the application reads files only; it never starts the editor, so executable stays
// unobserved.
export async function detectApp(ctx) {
  const observation = { id: 'vscode', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
  for (const root of appRoots(ctx)) {
    const pkg = appPackage(root);
    if (!pkg) continue;
    let version = null;
    try { version = JSON.parse(readFileSync(pkg, 'utf8')).version ?? null; } catch { observation.ambiguities.push({ kind: 'unreadable', detail: pkg }); }
    observation.candidates.push({ path: root, realPath: await fs.realpath(root).catch(() => root), manager: appManager(root, ctx.platform) });
    if (!observation.route) observation.route = { path: root, realPath: observation.candidates[0].realPath, manager: appManager(root, ctx.platform), architecture: null, ownership: null, version };
  }
  observation.installed = observation.candidates.length > 0;
  if (observation.candidates.length > 1) observation.ambiguities.push({ kind: 'collision', detail: observation.candidates.map((c) => c.path) });
  return observation;
}

// code.cmd on Windows runs the editor binary as Node on the bundled CLI script:
//   "%~dp0..\Code.exe" "%~dp0..\<commit>\resources\app\out\cli.js" %*  with ELECTRON_RUN_AS_NODE=1
// so the version query runs exactly that, without cmd.exe.
export async function codeLauncher(file, args) {
  if (!/\.cmd$/i.test(file)) return null;
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const m = text.match(/"%~dp0\.\.\\([^"]+\.exe)"\s+"%~dp0\.\.\\([^"]+cli\.js)"/i);
  if (!m) return null;
  const dir = path.dirname(path.dirname(file));
  // The shim spells its paths with backslashes; they are joined per segment so the result is a
  // path on the platform reading it.
  const at = (rel) => path.join(dir, ...rel.split('\\'));
  return { executable: at(m[1]), args: [at(m[2]), ...args], env: { ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' } };
}

// code --version prints the version, the commit and the architecture on three lines.
export const parseCodeVersion = (text) => String(text).trim().match(/^(\d+\.\d+\.\d+)/m)?.[1] ?? null;

export function binDir(ctx) {
  if (ctx.platform === 'darwin') return path.join(appRoots(ctx).find((r) => existsSync(r)) ?? '/Applications/Visual Studio Code.app/Contents', 'Resources', 'app', 'bin');
  if (ctx.platform === 'win32') return path.join(appRoots(ctx).find((r) => existsSync(r)) ?? appRoots(ctx)[0], 'bin');
  return '/snap/bin';
}

const snapAvailable = async (ctx) => {
  const [exe] = await (await import('../../src/adapters.mjs')).whichAll('snap', { env: ctx.env ?? process.env, platform: ctx.platform });
  if (!exe) return null;
  const r = await run({ executable: exe, args: ['info', 'code'], env: ctx.env ?? process.env, timeoutMs: 60_000 });
  return r.stdout.text.match(/latest\/stable:\s+(\d+\.\d+\.\d+)/)?.[1] ?? null;
};

// Archive copies agenv unpacked, newest first.
function archiveRoots(ctx) {
  const dir = path.dirname(archiveRoot(ctx, 'vscode', '0'));
  try { return readdirSync(dir).filter((v) => /^v\d/.test(v)).sort().reverse().map((v) => path.join(dir, v)); } catch { return []; }
}

// Microsoft's versioned archive for the exact version, checked against the sha256 its update service
// publishes for that build, for a version winget no longer offers.
const archiveOf = async (ctx, version) => {
  const res = await (ctx.fetchImpl ?? fetch)('https://update.code.visualstudio.com/api/versions/' + version + '/win32-' + (ctx.arch === 'arm64' ? 'arm64' : 'x64') + '-archive/stable', { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return null;
  const j = await res.json();
  return j.productVersion === version && /^[0-9a-f]{64}$/.test(j.sha256hash ?? '') && /^https:\/\//.test(j.url ?? '') ? { url: j.url, sha256: j.sha256hash } : null;
};
async function archiveApply(ctx, { version }, { runSteps }) {
  const got = await archiveOf(ctx, version);
  if (!got) return { status: 'unsupported', summary: 'Microsoft lists no Windows archive for ' + version, records: [] };
  const root = archiveRoot(ctx, 'vscode', version);
  return { records: await runSteps([{ fetch: { url: got.url, sha256: got.sha256, as: 'archive' } }, { mkdir: root }, { run: [windowsTar(ctx), '-xf', '{archive}', '-C', root] }], ctx) };
}

const app = (verb) => [
  route({ os: ['windows'], name: 'winget Microsoft.VisualStudioCode', offers: (ctx, v) => wingetOffers(ctx, 'Microsoft.VisualStudioCode', v), manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', permissions: ['network'], installRoot: '%LOCALAPPDATA%\\Programs\\Microsoft VS Code, for this user', integrity: 'winget checks the installer against the manifest InstallerSha256', source: SOURCES[0], plan: (ctx, { version }) => winget(verb, 'Microsoft.VisualStudioCode', version) }),
  route({ os: ['windows'], name: 'Microsoft versioned archive', owner: 'agenv', pin: 'exact', permissions: ['network', 'write-home'], installRoot: 'the agenv tools folder, for this user', integrity: 'sha256 the VS Code update service publishes for that build', source: 'https://code.visualstudio.com/docs/supporting/faq#_previous-release-versions', offers: async (ctx, v) => Boolean(await archiveOf(ctx, v)), plan: () => [], apply: archiveApply, verify: (after, { version }) => after.installed === true && after.route?.version === version }),
  route({ os: ['macos'], manager: 'brew', managerHint: BREW_HINT, pin: 'prefix', available: (ctx) => brewStable(ctx, 'visual-studio-code', { cask: true }), permissions: ['network'], installRoot: '/Applications/Visual Studio Code.app', integrity: 'Homebrew checks the download sha256 its cask records', source: SOURCES[1], plan: () => brew(verb, 'visual-studio-code', { cask: true }) }),
  route({ os: ['linux'], manager: 'snap', managerHint: 'this route needs snapd (https://snapcraft.io/docs/installing-snapd)', pin: 'prefix', available: snapAvailable, permissions: ['network', 'elevate'], installRoot: '/snap/code', integrity: 'snapd checks the snap against its signed assertion', source: SOURCES[2], plan: (ctx) => [{ run: asRoot(ctx, ['snap', verb === 'install' ? 'install' : 'refresh', 'code', ...(verb === 'install' ? ['--classic'] : [])]) }] }),
];

// The command is the application's bin folder on PATH; it needs the application first and has
// the application's version, so it is never installed or updated on its own.
const command = route({ os: ['windows', 'macos', 'linux'], requires: ['vscode'], pin: 'exact', idempotent: true, permissions: ['path'], installRoot: "the application's bin folder, added to this user's PATH", integrity: 'none needed: no bytes are downloaded', source: 'https://code.visualstudio.com/docs/setup/mac#_configure-the-path-with-vs-code', plan: (ctx) => [{ pathAdd: binDir(ctx) }] });

export const adapters = [
  lifecycleAdapter({
    id: 'vscode',
    commands: ['code'],
    surface: 'app',
    detect: detectApp,
    sources: SOURCES,
    operations: {
      install: app('install'),
      update: app('upgrade'),
      configure: unsupported("settings.json, keybindings and extensions are the person's profile files, which load writes only when the profile selects them", 'https://code.visualstudio.com/docs/configure/settings#_settings-file-locations'),
      repair: unsupported('agenv does not repair the editor in place; reinstall it through the installer that owns it', SOURCES[0]),
      auth: unsupported("Settings Sync and extension sign-ins are the person's own, made inside the editor", 'https://code.visualstudio.com/docs/configure/settings-sync'),
      service: unsupported('the editor runs no background service agenv manages', SOURCES[0]),
      uninstall: unsupported("agenv does not remove an editor that holds the person's extensions and workspaces", SOURCES[0]),
    },
  }),
  lifecycleAdapter({
    id: 'vscode-cli',
    commands: ['code'],
    parseVersion: parseCodeVersion,
    detect: commandAdapter({ id: 'vscode-cli', commands: ['code'], parseVersion: parseCodeVersion, launcher: codeLauncher }).detect,
    sources: SOURCES,
    operations: {
      install: command,
      repair: command,
      update: unsupported('the code command has the version of the application it belongs to; update vscode', SOURCES[0]),
      configure: unsupported('the command has no settings of its own', SOURCES[0]),
      auth: unsupported('the command holds no account', SOURCES[0]),
      service: unsupported('the command runs no background service', SOURCES[0]),
      uninstall: unsupported('the command goes with the application', SOURCES[0]),
    },
  }),
];

