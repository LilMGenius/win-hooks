// Cursor ships two products that share a name and nothing else agenv can observe: the Cursor CLI
// (command agent, alias cursor-agent; https://cursor.com/docs/cli/installation) and the Cursor
// desktop editor (https://cursor.com/download). They are two adapters, so one's presence never marks
// the other's lifecycle. The CLI installs through Cursor's own script, which bakes the release it
// installs into its body; agenv pins that release by the script's sha256 read on the day it was
// recorded and runs the downloaded file, never a pipe. The desktop installer is an interactive
// download, so installing and removing it are the person's steps; its editor data (~/.cursor and the
// app's user directory) is never touched.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, notApplicable, route, unsupported, userAction, userAuth } from '../../src/lifecycle.mjs';

export const SOURCES = Object.freeze({
  cli: 'https://cursor.com/docs/cli/installation',
  downloads: 'https://cursor.com/download',
  cliConfig: 'https://cursor.com/docs/cli/reference/configuration',
});

// The installer bodies, read 2026-11-03: each names the release it installs (downloads.cursor.com/lab/<release>).
export const SCRIPTS = Object.freeze({
  '2026.10.22-27dcf5f': {
    sh: { url: 'https://cursor.com/install', sha256: '77d44de2cb8d12245077e290870ca4085644c5cfd534ba96334c4d6eeb8f0a7c' },
    ps1: { url: 'https://cursor.com/install?win32=true', sha256: '6ff7f928f6371839555bbb6deccb9adf607df11555d7a254b0be779c9f55f4ad' },
  },
});

export function parseCliVersion(text) {
  return String(text ?? '').match(/\b(\d{4}\.\d{2}\.\d{2}-[0-9a-f]{7,})\b/)?.[1] ?? null;
}

// Where Cursor's script puts the CLI: %LOCALAPPDATA%\cursor-agent on Windows, ~/.local/share/cursor-agent
// linked from ~/.local/bin elsewhere.
const cursorRoot = /[\\/](cursor-agent)[\\/]/i;
const cliBase = commandAdapter({ id: 'cursor-cli', commands: ['agent', 'cursor-agent'], parseVersion: parseCliVersion });
export async function detectCli(ctx) {
  const d = await cliBase.detect(ctx);
  for (const c of d.candidates) if (!c.manager && cursorRoot.test(c.realPath)) c.manager = 'cursor-installer';
  if (d.route && !d.route.manager && cursorRoot.test(d.route.realPath)) {
    d.route.manager = 'cursor-installer';
    d.ambiguities = d.ambiguities.filter((a) => a.kind !== 'unknown-manager');
  }
  // Grok Build also installs a command named agent; one that does not print a Cursor release is not this CLI.
  if (d.executable && !d.route?.version) d.ambiguities.push({ kind: 'foreign-agent-command', detail: d.route?.realPath });
  return d;
}

function scriptStep(ctx, { version }) {
  const s = SCRIPTS[version];
  if (!s) throw new LifecycleError('no-digest', 'agenv carries no installer digest for Cursor CLI ' + version + ' (it has ' + Object.keys(SCRIPTS).join(', ') + '); it runs no installer it cannot check', null, 'unsupported');
  return ctx.platform === 'win32' ? [{ script: { ...s.ps1, shell: 'powershell' } }] : [{ script: { ...s.sh, shell: 'bash' } }];
}

const cliScript = route({ os: ['windows', 'macos', 'linux'], owner: 'cursor-installer', pin: 'table', permissions: ['network', 'path', 'write-home'], installRoot: '%LOCALAPPDATA%\\cursor-agent or ~/.local/share/cursor-agent, for this user', integrity: "sha256 of Cursor's installer script, which names the release it installs", source: SOURCES.cli, plan: scriptStep });

// Desktop: the app's own files, read without starting it.
export function desktopCandidates(ctx) {
  const env = ctx.env ?? process.env;
  if (ctx.platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local');
    return [path.join(local, 'Programs', 'cursor'), path.join(env.ProgramFiles ?? 'C:\\Program Files', 'cursor')].map((dir) => ({ dir, exe: path.join(dir, 'Cursor.exe'), pkg: path.join(dir, 'resources', 'app', 'package.json') }));
  }
  if (ctx.platform === 'darwin') return ['/Applications/Cursor.app', path.join(ctx.home, 'Applications', 'Cursor.app')].map((dir) => ({ dir, exe: path.join(dir, 'Contents', 'MacOS', 'Cursor'), pkg: path.join(dir, 'Contents', 'Resources', 'app', 'package.json') }));
  return ['/usr/share/cursor', '/opt/Cursor'].map((dir) => ({ dir, exe: path.join(dir, 'cursor'), pkg: path.join(dir, 'resources', 'app', 'package.json') }));
}

export async function detectDesktop(ctx) {
  const obs = { id: 'cursor-desktop', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
  for (const c of desktopCandidates(ctx)) {
    if (!existsSync(c.exe)) continue;
    let version = null;
    // The app is there either way; a package.json it cannot read leaves the version unknown and says why.
    try { version = JSON.parse(readFileSync(c.pkg, 'utf8')).version ?? null; } catch (e) { obs.ambiguities.push({ kind: 'unreadable-version', detail: c.pkg + ': ' + (e.code ?? e.message) }); }
    obs.candidates.push({ path: c.exe, realPath: c.exe, manager: 'vendor-installer', version });
  }
  obs.installed = obs.candidates.length > 0;
  if (obs.installed) obs.route = { ...obs.candidates[0], ownership: obs.candidates[0].path.startsWith(ctx.home) ? 'user' : 'system', architecture: null };
  if (obs.candidates.length > 1) obs.ambiguities.push({ kind: 'collision', detail: obs.candidates.map((c) => c.path) });
  return obs;
}

export const adapters = [
  lifecycleAdapter({
    id: 'cursor-cli',
    commands: ['agent'],
    parseVersion: parseCliVersion,
    detect: detectCli,
    sources: [SOURCES.cli],
    defaultVersion: '2026.10.22-27dcf5f',
    operations: {
      install: cliScript,
      update: cliScript,
      configure: notApplicable('CLI settings (~/.cursor/cli-config.json) are profile files, which load restores', SOURCES.cliConfig),
      repair: unsupported('Cursor documents no repair for the CLI; reinstall it at its pinned release', SOURCES.cli),
      auth: userAuth({ instruction: 'run agent login yourself; agenv copies no Cursor credential', source: SOURCES.cli }),
      service: unsupported('the Cursor CLI runs no background service', SOURCES.cli),
      uninstall: unsupported('Cursor documents no uninstall for the CLI', SOURCES.cli),
    },
  }),
  lifecycleAdapter({
    id: 'cursor-desktop',
    surface: 'app',
    commands: ['cursor'],
    detect: detectDesktop,
    sources: [SOURCES.downloads],
    operations: {
      install: userAction({ instruction: 'download and run the Cursor installer for this OS from https://cursor.com/download (Windows offers a User and a System build)', source: SOURCES.downloads }),
      update: notApplicable('the Cursor app updates itself', SOURCES.downloads),
      configure: notApplicable('editor settings and extensions are profile files load restores; agenv never rewrites the app user directory', SOURCES.downloads),
      repair: unsupported('Cursor documents no repair; reinstall from its downloads page', SOURCES.downloads),
      auth: userAuth({ instruction: 'sign in inside the Cursor app yourself', source: SOURCES.downloads }),
      service: unsupported('the Cursor app runs no background service agenv manages', SOURCES.downloads),
      uninstall: userAction({ instruction: "remove Cursor through the OS's app removal (Installed apps, Trash, or the package manager that installed the .deb or .rpm)", source: SOURCES.downloads }),
    },
  }),
];
