// The Claude and ChatGPT (Codex) desktop apps, each its own adapter and each separate from its CLI
// (claude-code, codex): an app's presence never marks a CLI's lifecycle, and a CLI on PATH never
// marks an app installed. Readiness is read from the app's own install record (the MSIX package on
// Windows, the app bundle on macOS, the dpkg record on Linux), never from a command name: Windows
// adds execution aliases such as claude-desktop.exe and chatgpt-desktop.exe, which are app
// launchers and not the claude or codex CLIs (observed 2026-11-03 under WindowsApps).
//   Claude Desktop (https://support.claude.com/en/articles/10065433-install-claude-desktop): an
//   interactive download on macOS and Windows; on Linux Anthropic's apt repository, which agenv
//   configures with the published key (pinned by sha256; Anthropic publishes the fingerprint
//   31DD DE24 DDFA B679 F42D 7BD2 BAA9 29FF 1A7E CACE) and installs at an exact package version.
//   ChatGPT desktop app, where Codex runs (https://learn.chatgpt.com/docs/windows/windows-app): on
//   Windows the Microsoft Store package (winget install --id 9PLM9XGG6VKS -s msstore), which installs
//   the Store's current build and cannot be pinned, so it stays the person's step; macOS is an
//   interactive download. Sessions, sign-in and settings live in each app's user data, which agenv
//   never writes or removes.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { LifecycleError, lifecycleAdapter, notApplicable, route, runArgv, unsupported, userAction, userAuth } from '../../src/lifecycle.mjs';
import { APT_HINT, asRoot } from '../../src/managers.mjs';
import { powershellProbe, probeExists, probeFailed, readIfPresent } from '../probes.mjs';

export const SOURCES = Object.freeze({
  claude: 'https://support.claude.com/en/articles/10065433-install-claude-desktop',
  claudeKey: 'https://downloads.claude.ai/claude-desktop/key.asc',
  chatgptWindows: 'https://learn.chatgpt.com/docs/windows/windows-app',
  chatgptApp: 'https://learn.chatgpt.com/docs/app',
});

const CLAUDE_KEY = Object.freeze({ url: SOURCES.claudeKey, sha256: 'bd70a5e4a268002704024ceba7f8446024114e94f3f0bdd11c23a9e592be81c6' });
const CLAUDE_REPO = 'deb [signed-by=/usr/share/keyrings/claude-desktop-archive-keyring.asc] https://downloads.claude.ai/claude-desktop/apt/stable stable main';

// Per app: MSIX package name, macOS bundle, Linux dpkg package and launcher.
const APPS = Object.freeze({
  'claude-desktop': { msix: 'Claude', bundle: 'Claude.app', deb: 'claude-desktop', alias: 'claude-desktop.exe' },
  'chatgpt-desktop': { msix: 'OpenAI.Codex', bundle: 'ChatGPT.app', deb: null, alias: 'chatgpt-desktop.exe' },
});

// The PowerShell of the environment the adapter acts in (ctx.env), so a probe reads that machine.
const ps = (ctx, script) => [path.join((ctx.env ?? process.env).SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

function parseAppx(stdout) {
  const j = JSON.parse(String(stdout).trim() || 'null');
  return j ? [].concat(j) : [];
}

function plistVersion(file) {
  return readIfPresent(() => readFileSync(file, 'utf8'), '').match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? null;
}

function parseDpkg(stdout) {
  const [status, version] = String(stdout).trim().split('\t');
  return /install ok installed/.test(status ?? '') ? version ?? null : null;
}

// The OS's own install records, read-only. ctx.appRecords replaces them in fixtures.
const records = {
  async msix(ctx, name) {
    const argv = ps(ctx, "Get-AppxPackage -Name '" + name + "' | Select-Object Name,Version,InstallLocation,PackageFamilyName | ConvertTo-Json -Compress");
    if (!probeExists(argv[0])) return null;
    // Get-AppxPackage loads the Appx module in a fresh Windows PowerShell; a cold CI runner once took
    // over 60 s (verify run 41748356045), so the limit leaves room before a silence counts as no answer.
    const r = await runArgv(argv, powershellProbe(ctx), { timeoutMs: 180_000 });
    if (r.status !== 'satisfied') throw probeFailed('Get-AppxPackage ' + name, r);
    return parseAppx(r.stdout.text)[0] ?? null;
  },
  async dpkg(ctx, pkg) {
    // No dpkg-query means no Debian package database, so the package is absent; dpkg-query exits 1
    // for a package it does not know. A query that timed out answered nothing.
    const r = await runArgv(['dpkg-query', '-W', '-f', '${Status}\t${Version}', pkg], ctx, { timeoutMs: 30_000 }).catch((e) => { if (e.code === 'command-missing') return null; throw e; });
    if (r?.timedOut) throw probeFailed('dpkg-query ' + pkg, r);
    return r?.exit === 0 ? parseDpkg(r.stdout.text) : null;
  },
  bundle: (ctx, file) => (existsSync(file) ? { version: plistVersion(path.join(file, 'Contents', 'Info.plist')) } : null),
};

export async function detectApp(id, ctx) {
  const app = APPS[id];
  const rec = { ...records, ...(ctx.appRecords ?? {}) };
  const obs = { id, installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
  if (ctx.platform === 'win32') {
    const pkg = await rec.msix(ctx, app.msix);
    if (pkg) obs.route = { path: pkg.InstallLocation, realPath: pkg.InstallLocation, manager: 'msix', ownership: 'user', version: pkg.Version, architecture: null, packageFamily: pkg.PackageFamilyName };
  } else if (ctx.platform === 'darwin') {
    for (const dir of ['/Applications', ...(ctx.home ? [path.join(ctx.home, 'Applications')] : [])]) {
      const b = path.join(dir, app.bundle);
      const hit = await rec.bundle(ctx, b);
      if (hit) { obs.route = { path: b, realPath: b, manager: 'vendor-installer', ownership: dir === '/Applications' ? 'system' : 'user', version: hit.version, architecture: null }; break; }
    }
  } else if (app.deb) {
    const version = await rec.dpkg(ctx, app.deb);
    if (version) obs.route = { path: '/usr/bin/' + app.deb, realPath: '/usr/bin/' + app.deb, manager: 'system-package', ownership: 'system', version, architecture: null };
  }
  obs.installed = obs.route !== null;
  return obs;
}

// Linux Claude Desktop: the key, checked against its pin, and the source line are written into the
// owned root first and then installed into place by root, then apt installs the exact version.
function claudeAptSteps(ctx, { version }) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new LifecycleError('unpinned', 'Claude Desktop installs need an exact package version, got ' + version, null, 'failed');
  if (!ctx.installRoot) throw new LifecycleError('no-owned-root', 'the Claude Desktop apt route stages its key and source under ctx.installRoot');
  const key = path.join(ctx.installRoot, 'claude-desktop-archive-keyring.asc');
  const list = path.join(ctx.installRoot, 'claude-desktop.list');
  const env = { DEBIAN_FRONTEND: 'noninteractive' };
  return [
    { fetch: { ...CLAUDE_KEY, to: key } },
    { write: { path: list, text: CLAUDE_REPO + '\n' } },
    { run: asRoot(ctx, ['install', '-m', '0644', key, '/usr/share/keyrings/claude-desktop-archive-keyring.asc']) },
    { run: asRoot(ctx, ['install', '-m', '0644', list, '/etc/apt/sources.list.d/claude-desktop.list']) },
    { run: asRoot(ctx, ['apt-get', 'update']), env },
    { run: asRoot(ctx, ['apt-get', 'install', '-y', '--no-install-recommends', 'claude-desktop=' + version]), env },
  ];
}

export const adapters = [
  lifecycleAdapter({
    id: 'claude-desktop',
    surface: 'app',
    commands: ['claude-desktop'],
    detect: (ctx) => detectApp('claude-desktop', ctx),
    sources: [SOURCES.claude, SOURCES.claudeKey],
    defaultVersion: '4.4212.0',
    operations: {
      install: [
        route({ os: ['linux'], manager: 'apt-get', managerHint: APT_HINT, owner: 'system-package', pin: 'exact', permissions: ['network', 'elevate'], installRoot: '/usr, for every user', integrity: 'the repository key is pinned by sha256; apt checks packages against the signed index', source: SOURCES.claude, plan: claudeAptSteps, verify: (d, { version }) => d.installed === true && d.route?.version === version }),
        userAction({ os: ['windows', 'macos'], instruction: 'download Claude Desktop from https://claude.com/download and open the installer yourself', source: SOURCES.claude }),
      ],
      update: [
        route({ os: ['linux'], manager: 'apt-get', managerHint: APT_HINT, owner: 'system-package', pin: 'exact', permissions: ['network', 'elevate'], source: SOURCES.claude, plan: claudeAptSteps, verify: (d, { version }) => d.route?.version === version }),
        notApplicable('Claude Desktop updates itself on macOS and Windows', SOURCES.claude),
      ],
      configure: notApplicable('claude_desktop_config.json and app settings are profile data, which load restores; agenv never writes the app\'s user data', SOURCES.claude),
      repair: unsupported('Anthropic documents no repair; reinstall the app', SOURCES.claude),
      auth: userAuth({ instruction: 'sign in inside Claude Desktop yourself; this is separate from the claude CLI sign-in', source: SOURCES.claude }),
      service: unsupported('Claude Desktop runs no background service agenv manages', SOURCES.claude),
      uninstall: [
        route({ os: ['linux'], manager: 'apt-get', permissions: ['elevate'], source: SOURCES.claude, plan: (ctx) => [{ run: asRoot(ctx, ['apt-get', 'remove', '-y', 'claude-desktop']), env: { DEBIAN_FRONTEND: 'noninteractive' } }] }),
        userAction({ os: ['windows', 'macos'], instruction: 'remove Claude through Installed apps (Windows) or by moving it to the Trash (macOS) yourself', source: SOURCES.claude }),
      ],
    },
  }),
  lifecycleAdapter({
    id: 'chatgpt-desktop',
    surface: 'app',
    commands: ['chatgpt-desktop'],
    detect: (ctx) => detectApp('chatgpt-desktop', ctx),
    sources: [SOURCES.chatgptApp, SOURCES.chatgptWindows],
    operations: {
      install: [
        userAction({ os: ['windows'], instruction: 'install the ChatGPT desktop app yourself from the Microsoft Store (winget install --id 9PLM9XGG6VKS -s msstore); the Store installs its current build, which agenv cannot pin', source: SOURCES.chatgptWindows }),
        userAction({ os: ['macos'], instruction: 'download the ChatGPT desktop app for macOS from https://learn.chatgpt.com/docs/app yourself', source: SOURCES.chatgptApp }),
        unsupported('the docs name a Linux build, but its install page (learn.chatgpt.com/docs/app/linux) answered 404 on 2026-11-03, so agenv records no Linux route', SOURCES.chatgptApp),
      ],
      update: notApplicable('the ChatGPT desktop app updates through the Microsoft Store or itself', SOURCES.chatgptWindows),
      configure: notApplicable('the app keeps its settings and sessions in its own user data; Codex settings are CODEX_HOME files load restores', SOURCES.chatgptApp),
      repair: unsupported('OpenAI documents no repair for the desktop app; reinstall it', SOURCES.chatgptWindows),
      auth: userAuth({ instruction: 'sign in inside the ChatGPT desktop app yourself; the codex CLI keeps its own sign-in', source: SOURCES.chatgptApp }),
      service: unsupported('the desktop app runs no background service agenv manages', SOURCES.chatgptApp),
      uninstall: [
        userAction({ os: ['windows', 'macos'], instruction: 'remove the ChatGPT desktop app through Installed apps (Windows) or the Trash (macOS) yourself', source: SOURCES.chatgptWindows }),
        unsupported('agenv records no Linux route for the ChatGPT desktop app', SOURCES.chatgptApp),
      ],
    },
  }),
];
