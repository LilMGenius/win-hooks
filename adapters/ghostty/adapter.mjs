// Ghostty, a terminal application. Its project ships an official build for macOS only
// (https://ghostty.org/docs/install/binary): the signed app from ghostty.org or the Homebrew cask,
// which agenv uses. Linux builds come from distribution packages the Ghostty project does not
// produce, and there is no Windows build, so both are unsupported with that reason, shown before
// anything changes; agenv never installs another terminal in its place.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, notApplicable, route, unsupported } from '../../src/lifecycle.mjs';
import { BREW_HINT, brew, brewStable } from '../../src/managers.mjs';

const SOURCE = 'https://ghostty.org/docs/install/binary';
export const NO_LINUX = 'the Ghostty project publishes no Linux build of its own; distributions package it, so install it from your distribution or pick another terminal yourself';
export const NO_WINDOWS = 'Ghostty has no Windows build; agenv installs nothing in its place, so pick a Windows terminal yourself (Windows Terminal ships with Windows 11)';

export function appBundles(ctx) {
  if (ctx.ghosttyApps) return ctx.ghosttyApps;
  return [path.join(ctx.home ?? '', 'Applications', 'Ghostty.app'), '/Applications/Ghostty.app'];
}

const commandDetect = commandAdapter({ id: 'ghostty', commands: ['ghostty'] }).detect;

// On macOS the app bundle is the installation, read from its Info.plist without starting it;
// elsewhere a ghostty command on PATH is reported as found, whoever installed it.
export async function detect(ctx) {
  if (ctx.platform !== 'darwin') return commandDetect(ctx);
  const observation = { id: 'ghostty', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
  for (const app of appBundles(ctx)) {
    const plist = path.join(app, 'Contents', 'Info.plist');
    if (!existsSync(plist)) continue;
    const version = readFileSync(plist, 'utf8').match(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/)?.[1] ?? null;
    observation.candidates.push({ path: app, realPath: app, manager: null });
    observation.route ??= { path: app, realPath: app, manager: null, architecture: null, ownership: app.startsWith('/Applications/') ? 'system' : 'user', version };
  }
  observation.installed = observation.candidates.length > 0;
  return observation;
}

const mac = (verb) => route({ os: ['macos'], manager: 'brew', managerHint: BREW_HINT, pin: 'prefix', available: (ctx) => brewStable(ctx, 'ghostty', { cask: true }), permissions: ['network'], installRoot: '/Applications/Ghostty.app', integrity: 'Homebrew checks the download sha256 its cask records', source: SOURCE, plan: () => brew(verb, 'ghostty', { cask: true }) });
const elsewhere = () => [unsupported(NO_LINUX, SOURCE, { os: ['linux'] }), unsupported(NO_WINDOWS, SOURCE, { os: ['windows'] })];

export const adapters = [
  lifecycleAdapter({
    id: 'ghostty',
    commands: ['ghostty'],
    surface: 'app',
    detect,
    sources: [SOURCE],
    operations: {
      install: [mac('install'), ...elsewhere()],
      update: [mac('upgrade'), ...elsewhere()],
      configure: notApplicable('the Ghostty config file is a profile file the files adapter writes when selected', 'https://ghostty.org/docs/config'),
      repair: unsupported('agenv does not repair the app in place; reinstall it through Homebrew', SOURCE),
      auth: notApplicable('Ghostty holds no account', SOURCE),
      service: notApplicable('Ghostty runs no background service', SOURCE),
      uninstall: unsupported('agenv does not remove a terminal the person may be using', SOURCE),
    },
  }),
];

