// Grok Build (xAI's coding agent, command grok; https://docs.x.ai/build/overview) through the
// installer scripts xAI publishes at x.ai/cli/install.sh and install.ps1. Both take the version to
// install as their first argument and put the binary in ~/.grok/bin (%USERPROFILE%\.grok\bin), so
// agenv pins the script by sha256 read on the day it was recorded and passes the pinned version;
// later updates go through the CLI's own grok update --version. The script leaves ~/.grok/bin off
// the login PATH (a fresh login shell did not find grok in a clean Ubuntu guest), so the install
// adds it through the same PATH step every agenv install uses. Sign-in is grok login, the person's
// step. xAI documents no uninstall, so it is unsupported rather than guessed; the documented
// platforms are macOS, Linux and WSL through the shell script and Windows through PowerShell, on
// x86_64 and aarch64 (the scripts refuse any other machine).
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, notApplicable, route, unsupported, userAuth } from '../../src/lifecycle.mjs';

export const SOURCES = Object.freeze({
  overview: 'https://docs.x.ai/build/overview',
  cli: 'https://docs.x.ai/build/cli/reference',
  installSh: 'https://x.ai/cli/install.sh',
  installPs1: 'https://x.ai/cli/install.ps1',
});

// Installer bodies read 2026-11-03; each installs the version passed as its first argument.
export const SCRIPTS = Object.freeze({
  sh: { url: SOURCES.installSh, sha256: 'dcc19d498e14f96ab93828251b2848fde94cc2ab0bd6f9cad9baffbf7a229182' },
  ps1: { url: SOURCES.installPs1, sha256: '8044048fd60eb9f39fe694f290e6456cd77ec77075a111610d5104a7670afe4f' },
});

const SEMVER = /^\d+\.\d+\.\d+(-[A-Za-z0-9._]+)?$/;
export const parseVersion = (text) => String(text ?? '').match(/\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9._]+)?)\b/)?.[1] ?? null;

const base = commandAdapter({ id: 'grok-build', commands: ['grok'], versionArgs: ['version'], parseVersion });
// The scripts install into ~/.grok (bin links into downloads), which no package manager owns.
export async function detect(ctx) {
  const d = await base.detect(ctx);
  if (d.route && [d.route.path, d.route.realPath].some((p) => /[\\/]\.grok[\\/]/.test(p))) {
    d.route.manager = 'grok-installer';
    d.ambiguities = d.ambiguities.filter((a) => a.kind !== 'unknown-manager');
  }
  return d;
}

function installSteps(ctx, { version }) {
  if (!SEMVER.test(version ?? '')) throw new LifecycleError('unpinned', 'Grok Build installs need an exact X.Y.Z version, got ' + version, null, 'failed');
  const bin = path.join(ctx.home, '.grok', 'bin');
  return ctx.platform === 'win32' ? [{ script: { ...SCRIPTS.ps1, shell: 'powershell', args: [version] } }, { pathAdd: bin }] : [{ script: { ...SCRIPTS.sh, shell: 'bash', args: [version] } }, { pathAdd: bin }];
}

const ALL = ['windows', 'macos', 'linux'];

export const adapters = [
  lifecycleAdapter({
    id: 'grok-build',
    commands: ['grok'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '1.0.70',
    operations: {
      install: route({ os: ALL, owner: 'grok-installer', pin: 'exact', permissions: ['network', 'write-home', 'path'], installRoot: '~/.grok/bin, for this user', integrity: "sha256 of xAI's installer script; the script fetches the release binary itself", source: SOURCES.overview, plan: installSteps }),
      update: route({ os: ALL, manager: 'grok', owner: 'grok-installer', pin: 'exact', permissions: ['network', 'write-home'], source: SOURCES.cli, plan: (ctx, { version }) => [{ run: ['grok', 'update', '--version', version] }] }),
      configure: notApplicable('~/.grok/config.toml is a profile file, which load restores', SOURCES.overview),
      repair: unsupported('xAI documents no repair; reinstall at the pinned version', SOURCES.cli),
      // The CLI itself names --device-code (grok 1.0.70, read in a clean guest); the docs say --device-auth.
      auth: userAuth({ instruction: 'run grok login yourself (grok login --device-code without a browser), or set XAI_API_KEY in your own environment; agenv copies no credential', source: SOURCES.cli }),
      service: unsupported('Grok Build runs no background service', SOURCES.cli),
      uninstall: unsupported('xAI documents no uninstall for Grok Build', SOURCES.cli),
    },
  }),
];
