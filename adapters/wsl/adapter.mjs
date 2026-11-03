// The Windows Subsystem for Linux itself (https://learn.microsoft.com/windows/wsl/install), Windows
// only, distinct from any distribution inside it (hermes-wsl reads those). Installing WSL enables
// Windows features and needs an administrator and a restart, so it is the person's step
// (wsl --install), never run by agenv; updating the WSL package is wsl --update, which also needs
// elevation and is theirs too. agenv reads wsl --version and the global ~/.wslconfig
// (https://learn.microsoft.com/windows/wsl/wsl-config), which the profile restores; a changed
// .wslconfig takes effect after wsl --shutdown, which stops every running distribution, so agenv
// never runs it.
import path from 'node:path';
import { lifecycleAdapter, notApplicable, runArgv, unsupported, userAction } from '../../src/lifecycle.mjs';
import { probeExists, probeFailed } from '../probes.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const SOURCES = Object.freeze({ install: 'https://learn.microsoft.com/en-us/windows/wsl/install', config: 'https://learn.microsoft.com/en-us/windows/wsl/wsl-config' });
export const FILES = Object.freeze([
  { repo: 'configs/wsl/.wslconfig', live: '{HOME}/.wslconfig', optional: true, secret: false, windowsOnly: true },
]);

// wsl --version prints UTF-16 and localised labels; the first dotted four-part number is WSL's.
function parseWslVersion(text) {
  return String(text ?? '').replace(/\u0000/g, '').match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? null;
}

const wslExe = (ctx) => path.join((ctx.env ?? process.env).SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
export async function detect(ctx) {
  const obs = { id: 'wsl', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], settings: [] };
  if (ctx.platform !== 'win32') return obs;
  obs.settings = settingsFiles(FILES, ctx);
  if (!ctx.wslVersion && !probeExists(wslExe(ctx))) return obs;
  const r = ctx.wslVersion ? await ctx.wslVersion() : await runArgv([wslExe(ctx), '--version'], ctx, { timeoutMs: 30_000 });
  // A missing wsl.exe or the inbox usage error is an absent WSL; a query that timed out or could
  // not start answered nothing.
  if (r.timedOut || (r.error && r.error !== 'ENOENT')) throw probeFailed('wsl --version', r);
  const version = r.exit === 0 ? parseWslVersion(r.stdout?.text ?? r.stdout) : null;
  // An inbox wsl.exe without the WSL package answers --version with a usage error.
  obs.installed = version !== null;
  obs.executable = version !== null;
  if (version) obs.route = { path: wslExe(ctx), realPath: wslExe(ctx), manager: 'msix', ownership: 'system', version, architecture: null };
  return obs;
}

export const adapters = [
  lifecycleAdapter({
    id: 'wsl',
    surface: 'environment',
    commands: ['wsl'],
    detect,
    sources: Object.values(SOURCES),
    operations: {
      install: [userAction({ os: ['windows'], instruction: 'run wsl --install yourself from an administrator terminal and restart; it enables the Virtual Machine Platform feature, which agenv never does', source: SOURCES.install }), unsupported('WSL exists only on Windows', SOURCES.install)],
      update: [userAction({ os: ['windows'], instruction: 'run wsl --update yourself from an administrator terminal', source: SOURCES.install }), unsupported('WSL exists only on Windows', SOURCES.install)],
      configure: notApplicable('%UserProfile%\\.wslconfig is a profile file, which load restores; it applies after wsl --shutdown, which you run', SOURCES.config),
      repair: unsupported('WSL repair belongs to Windows; agenv never restarts or repairs WSL', SOURCES.install),
      auth: notApplicable('WSL holds no account', SOURCES.install),
      service: unsupported('agenv starts and stops no WSL virtual machine', SOURCES.config),
      uninstall: [userAction({ os: ['windows'], instruction: 'remove WSL and its distributions yourself through Installed apps or wsl --uninstall', source: SOURCES.install }), unsupported('WSL exists only on Windows', SOURCES.install)],
    },
  }),
];

