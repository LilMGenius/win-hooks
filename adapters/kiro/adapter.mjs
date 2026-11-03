// Kiro (Amazon's agentic IDE; https://kiro.dev/downloads/) installs on Windows through winget
// (Amazon.Kiro, at an exact version), and on macOS and Linux from Kiro's interactive downloads, which
// stay the person's step. Its user-level MCP config is ~/.kiro/settings/mcp.json
// (https://kiro.dev/docs/mcp/configuration/), which the profile restores; Kiro's sign-in lives in
// the app's own user data and is never captured.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { lifecycleAdapter, notApplicable, route, unsupported, userAction, userAuth } from '../../src/lifecycle.mjs';
import { WINGET_HINT, winget, wingetOffers } from '../../src/managers.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const SOURCES = Object.freeze({ downloads: 'https://kiro.dev/downloads/', mcp: 'https://kiro.dev/docs/mcp/configuration/', winget: 'https://github.com/microsoft/winget-pkgs/tree/master/manifests/a/Amazon/Kiro' });
export const FILES = Object.freeze([
  { repo: 'configs/kiro/mcp.json', live: '{HOME}/.kiro/settings/mcp.json', optional: true, secret: false, rewritePaths: true },
]);

export function appRoots(ctx) {
  const env = ctx.env ?? process.env;
  if (ctx.kiroRoots) return ctx.kiroRoots;
  if (ctx.platform === 'win32') return [path.join(env.LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local'), 'Programs', 'Kiro')];
  if (ctx.platform === 'darwin') return ['/Applications/Kiro.app/Contents', path.join(ctx.home, 'Applications', 'Kiro.app', 'Contents')];
  return ['/usr/share/kiro', '/opt/Kiro'];
}

// The app's own package.json, read without starting it.
export async function detect(ctx) {
  const obs = { id: 'kiro', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], settings: settingsFiles(FILES, ctx) };
  for (const root of appRoots(ctx)) {
    const pkg = [path.join(root, 'resources', 'app', 'package.json'), path.join(root, 'Resources', 'app', 'package.json')].find((f) => existsSync(f));
    if (!pkg) continue;
    let version = null;
    try { version = JSON.parse(readFileSync(pkg, 'utf8')).version ?? null; } catch { obs.ambiguities.push({ kind: 'unreadable', detail: pkg }); }
    obs.route = { path: root, realPath: root, manager: ctx.platform === 'win32' ? 'vendor-installer' : 'vendor-download', ownership: 'user', version, architecture: null };
    obs.installed = true;
    break;
  }
  return obs;
}

const windows = route({ os: ['windows'], name: 'winget Amazon.Kiro', manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', offers: (ctx, v) => wingetOffers(ctx, 'Amazon.Kiro', v), permissions: ['network'], installRoot: '%LOCALAPPDATA%\\Programs\\Kiro, for this user', integrity: 'winget checks the installer against the manifest InstallerSha256', source: SOURCES.winget, plan: (ctx, { version }) => winget('install', 'Amazon.Kiro', version), verify: (d, { version }) => d.installed === true && (!version || d.route?.version === version) });
const upgrade = route({ os: ['windows'], name: 'winget Amazon.Kiro', manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', offers: (ctx, v) => wingetOffers(ctx, 'Amazon.Kiro', v), permissions: ['network'], source: SOURCES.winget, plan: (ctx, { version }) => winget('upgrade', 'Amazon.Kiro', version), verify: (d, { version }) => d.route?.version === version });

export const adapters = [
  lifecycleAdapter({
    id: 'kiro',
    surface: 'app',
    commands: ['kiro'],
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '1.4.86',
    operations: {
      install: [windows, userAction({ os: ['macos', 'linux'], instruction: 'download Kiro for this OS from https://kiro.dev/downloads/ and install it yourself', source: SOURCES.downloads })],
      update: [upgrade, notApplicable('Kiro updates itself on macOS and Linux', SOURCES.downloads)],
      configure: notApplicable('~/.kiro/settings/mcp.json is a profile file, which load restores', SOURCES.mcp),
      repair: unsupported('Kiro documents no repair; reinstall it', SOURCES.downloads),
      auth: userAuth({ instruction: 'sign in inside Kiro yourself; agenv copies no credential', source: SOURCES.downloads }),
      service: unsupported('Kiro runs no background service agenv manages', SOURCES.downloads),
      uninstall: [route({ os: ['windows'], manager: 'winget', permissions: [], source: SOURCES.winget, plan: () => [{ run: ['winget', 'uninstall', '--id', 'Amazon.Kiro', '--exact', '--silent', '--disable-interactivity'] }], verify: (d) => d.installed === false }), userAction({ os: ['macos', 'linux'], instruction: 'remove Kiro through the OS (Trash on macOS, the package manager on Linux) yourself', source: SOURCES.downloads })],
    },
  }),
];

