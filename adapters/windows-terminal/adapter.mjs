// Windows Terminal (https://learn.microsoft.com/windows/terminal/install), Windows only. Installed
// through winget (Microsoft.WindowsTerminal, the msixbundle GitHub publishes) at an exact version.
// It is read from the MSIX record, never from wt.exe, which is an execution alias. Its settings are
// the packaged LocalState/settings.json the profile restores, or the unpackaged path for Scoop or
// Chocolatey installs; the Preview build is a separate package and not this adapter's.
import path from 'node:path';
import { lifecycleAdapter, notApplicable, route, runArgv, unsupported } from '../../src/lifecycle.mjs';
import { WINGET_HINT, winget, wingetOffers } from '../../src/managers.mjs';
import { powershellProbe, probeExists, probeFailed } from '../probes.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const SOURCES = Object.freeze({ install: 'https://learn.microsoft.com/en-us/windows/terminal/install', releases: 'https://github.com/microsoft/terminal/releases' });
export const PACKAGE = 'Microsoft.WindowsTerminal';
export const FILES = Object.freeze([
  { repo: 'configs/terminal/windows-terminal.json', live: '{LOCALAPPDATA}/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json', optional: true, secret: false, rewritePaths: true, windowsOnly: true },
  { live: '{LOCALAPPDATA}/Microsoft/Windows Terminal/settings.json', optional: true, secret: false, windowsOnly: true, reason: 'unpackaged installs (Scoop, Chocolatey)' },
]);

// The PowerShell of the environment the adapter acts in (ctx.env), so a probe reads that machine.
const ps = (ctx, script) => [path.join((ctx.env ?? process.env).SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];

export async function detect(ctx) {
  const obs = { id: 'windows-terminal', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], settings: [] };
  if (ctx.platform !== 'win32') return obs;
  obs.settings = settingsFiles(FILES, ctx);
  const pkg = ctx.msixRecord ? await ctx.msixRecord(PACKAGE) : await (async () => {
    const argv = ps(ctx, "Get-AppxPackage -Name '" + PACKAGE + "' | Select-Object Version,InstallLocation | ConvertTo-Json -Compress");
    if (!probeExists(argv[0])) return null;
    // Get-AppxPackage loads the Appx module in a fresh Windows PowerShell; a cold CI runner once took
    // over 60 s (verify run 41748356045), so the limit leaves room before a silence counts as no answer.
    const r = await runArgv(argv, powershellProbe(ctx), { timeoutMs: 180_000 });
    if (r.status !== 'satisfied') throw probeFailed('Get-AppxPackage ' + PACKAGE, r);
    const text = String(r.stdout.text ?? '').trim();
    return text ? JSON.parse(text) : null;
  })();
  if (pkg) {
    obs.installed = true;
    obs.route = { path: pkg.InstallLocation, realPath: pkg.InstallLocation, manager: 'msix', ownership: 'user', version: pkg.Version, architecture: null };
  }
  return obs;
}

const winRoute = (verb) => route({ os: ['windows'], absentReason: 'Windows Terminal exists only on Windows', name: 'winget ' + PACKAGE, manager: 'winget', managerHint: WINGET_HINT, owner: 'msix', pin: 'exact', offers: (ctx, v) => wingetOffers(ctx, PACKAGE, v), permissions: ['network'], installRoot: 'the MSIX package store, for this user', integrity: 'winget checks the msixbundle against the manifest InstallerSha256; Windows checks its signature', source: SOURCES.install, plan: (ctx, { version }) => winget(verb, PACKAGE, version), verify: (d, { version }) => d.installed === true && (!version || d.route?.version === version) });

export const adapters = [
  lifecycleAdapter({
    id: 'windows-terminal',
    surface: 'app',
    commands: ['wt'],
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '1.25.2733.0',
    operations: {
      install: winRoute('install'),
      update: winRoute('upgrade'),
      configure: notApplicable('LocalState/settings.json is a profile file, which load restores', SOURCES.install),
      repair: unsupported('Windows Terminal documents no repair; reinstall the package', SOURCES.install),
      auth: notApplicable('Windows Terminal holds no account', SOURCES.install),
      service: unsupported('Windows Terminal runs no background service', SOURCES.install),
      uninstall: route({ os: ['windows'], absentReason: 'Windows Terminal exists only on Windows', manager: 'winget', permissions: [], source: SOURCES.install, plan: () => [{ run: ['winget', 'uninstall', '--id', PACKAGE, '--exact', '--silent', '--disable-interactivity'] }], verify: (d) => d.installed === false }),
    },
  }),
];

