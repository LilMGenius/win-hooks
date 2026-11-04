// Hermes Agent (NousResearch/hermes-agent) has two execution environments that are separate
// support targets: the native install (Linux and macOS through install.sh into ~/.hermes, native
// Windows through install.ps1 into %LOCALAPPDATA%\hermes; https://hermes-agent.nousresearch.com/docs/getting-started/installation)
// and the same Linux install inside a WSL2 distribution on Windows
// (https://hermes-agent.nousresearch.com/docs/user-guide/windows-wsl-quickstart). They are two
// adapters, so a native install never reports WSL support and the reverse.
// Both installer scripts are pinned by the sha256 of their bodies (read 2026-11-03) and run from the
// verified file non-interactively at a release's commit (--commit / -Commit), so the version is the
// pin, not "latest". WSL itself is never enabled, installed or restarted by agenv: a missing WSL2
// distribution is needs-consent naming wsl --install and its reboot. Uninstall is hermes uninstall,
// whose default keeps configuration and user data; the gateway needs the person's messaging tokens,
// so the service is theirs to set up.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { download } from '../../src/download.mjs';
import { LifecycleError, lifecycleAdapter, notApplicable, route, runArgv, unsupported, userAction, userAuth } from '../../src/lifecycle.mjs';
import { probeExists, probeFailed } from '../probes.mjs';

export const SOURCES = Object.freeze({
  install: 'https://hermes-agent.nousresearch.com/docs/getting-started/installation',
  updating: 'https://hermes-agent.nousresearch.com/docs/getting-started/updating',
  wsl: 'https://hermes-agent.nousresearch.com/docs/user-guide/windows-wsl-quickstart',
  readme: 'https://github.com/NousResearch/hermes-agent/blob/main/README.md',
});

export const SCRIPTS = Object.freeze({
  sh: { url: 'https://hermes-agent.nousresearch.com/install.sh', sha256: 'abf338605dae6dd28d101673ac6aed7995c955745db46d47676bc591a7957209' },
  ps1: { url: 'https://hermes-agent.nousresearch.com/install.ps1', sha256: '44bb5b021498c0bba95f77ac30b6c4676f3ffb7aa92ea48c731cd0940e941cdc' },
});
// Release tag -> commit, read from the GitHub tag ref.
export const RELEASES = Object.freeze({ '0.22.6': '49138a605822a48a0cc4824a7723f09276786861' });

export const parseVersion = (text) => String(text ?? '').match(/\bv?(\d+\.\d+\.\d+)\b/)?.[1] ?? null;
const base = commandAdapter({ id: 'hermes', commands: ['hermes'], parseVersion });

export async function detect(ctx) {
  // The hermes launcher finds its install through HERMES_HOME or the home directory, and detection's
  // version query runs with a scratch home, so the real Hermes home is named explicitly; without it
  // a working install answered "no dependency environment is committed" (clean Ubuntu guest).
  const env = ctx.env ?? process.env;
  const local = env.LOCALAPPDATA ?? path.join(ctx.home ?? '', 'AppData', 'Local');
  const hermesHome = env.HERMES_HOME ?? (ctx.platform === 'win32' ? path.join(local, 'hermes') : path.join(ctx.home ?? '', '.hermes'));
  const d = await base.detect({ ...ctx, env: { ...env, HERMES_HOME: hermesHome } });
  if (d.route && /[\\/](\.hermes|hermes)[\\/]/i.test(d.route.realPath + d.route.path)) {
    d.route.manager = 'hermes-installer';
    d.ambiguities = d.ambiguities.filter((a) => a.kind !== 'unknown-manager');
  }
  return d;
}

function commitFor(version) {
  const c = RELEASES[version];
  if (!c) throw new LifecycleError('no-digest', 'agenv carries no commit for Hermes ' + version + ' (it has ' + Object.keys(RELEASES).join(', ') + ')', null, 'unsupported');
  return c;
}

function nativeSteps(ctx, { version }) {
  const commit = commitFor(version);
  if (ctx.platform === 'win32') return [{ script: { ...SCRIPTS.ps1, shell: 'powershell', args: ['-Commit', commit, '-NonInteractive', '-SkipBrowser', '-SkipComputerUse'] } }];
  return [{ script: { ...SCRIPTS.sh, shell: 'bash', args: ['--commit', commit, '--non-interactive', '--skip-browser'] } }, { pathAdd: path.join(ctx.home, '.local', 'bin') }];
}

const ALL = ['windows', 'macos', 'linux'];
const native = route({ os: ALL, owner: 'hermes-installer', pin: 'table', permissions: ['network', 'write-home', 'path'], installRoot: '~/.hermes or %LOCALAPPDATA%\\hermes, for this user', integrity: "sha256 of the Hermes installer script, run at the release's commit", source: SOURCES.install, plan: nativeSteps });

// WSL: the distributions wsl.exe reports, with their WSL version. wsl -l -v prints UTF-16.
export function parseWslList(text) {
  const clean = String(text).replace(/\u0000/g, '');
  const out = [];
  for (const line of clean.split(/\r?\n/).slice(1)) {
    const m = line.match(/^\s*(\*)?\s*(\S+)\s+(Running|Stopped|Installing|Converting|Uninstalling)\s+(\d)\s*$/);
    if (m) out.push({ name: m[2], default: m[1] === '*', state: m[3], version: Number(m[4]) });
  }
  return out;
}

const wslExe = (ctx = {}) => path.join((ctx.env ?? process.env).SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe');
// One wsl.exe call; ctx.wslRun replaces it in fixtures. A missing wsl.exe answers as absent (null); a
// call that timed out or could not start answered nothing, so it is a detection failure.
async function wsl(ctx, args, timeoutMs, what) {
  if (!ctx.wslRun && !probeExists(wslExe(ctx))) return null;
  const r = ctx.wslRun ? await ctx.wslRun(args, { timeoutMs }) : await runArgv([wslExe(ctx), ...args], ctx, { timeoutMs });
  if (r.timedOut || (r.error && r.error !== 'ENOENT')) throw probeFailed(what, r);
  return r.error === 'ENOENT' ? null : r;
}
async function wslDistros(ctx) {
  const r = await wsl(ctx, ['-l', '-v'], 30_000, 'wsl -l -v');
  if (!r || r.exit !== 0) return { available: false, distros: [], reason: r ? 'wsl -l -v exited ' + r.exit : 'wsl.exe is not present' };
  return { available: true, distros: parseWslList(r.stdout.text) };
}

async function detectWsl(ctx) {
  const obs = { id: 'hermes-wsl', installed: false, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], environment: null };
  if (ctx.platform !== 'win32') { obs.ambiguities.push({ kind: 'not-windows', detail: 'WSL exists only on Windows' }); return obs; }
  const w = await wslDistros(ctx);
  const distro = w.distros.find((d) => d.version === 2 && (ctx.wslDistro ? d.name === ctx.wslDistro : d.default)) ?? null;
  obs.environment = { wsl: w.available, distro: distro?.name ?? null, wsl1Only: w.distros.length > 0 && !w.distros.some((d) => d.version === 2) };
  if (!distro) return obs;
  const r = await wsl(ctx, ['-d', distro.name, '--', 'bash', '-lc', 'hermes --version'], 60_000, 'hermes --version in WSL ' + distro.name);
  obs.installed = r?.exit === 0;
  obs.executable = r?.exit === 0;
  if (obs.installed) obs.route = { path: 'wsl:' + distro.name + ':~/.hermes', realPath: 'wsl:' + distro.name + ':~/.hermes', manager: 'hermes-installer', ownership: 'user', version: parseVersion(r.stdout.text), architecture: null };
  return obs;
}

// Inside an existing WSL2 distribution only; the verified script is handed to the distro by its /mnt path.
async function wslInstallApply(ctx, { version }, { runSteps }) {
  const w = await wslDistros(ctx);
  const distro = w.distros.find((d) => d.version === 2 && (ctx.wslDistro ? d.name === ctx.wslDistro : d.default));
  if (!distro) return { status: 'needs-consent', summary: w.available ? 'no WSL2 distribution is the default (WSL1 does not run Hermes reliably); run wsl --set-version <distro> 2 yourself' : 'WSL is not installed; run wsl --install from an administrator terminal and reboot yourself. agenv never enables or restarts WSL', records: [] };
  const commit = commitFor(version);
  const got = await download({ url: SCRIPTS.sh.url, sha256: SCRIPTS.sh.sha256, cacheDir: ctx.cacheDir ?? path.join(ctx.home, '.cache', 'agenv') });
  const mnt = '/mnt/' + got.path[0].toLowerCase() + got.path.slice(2).replaceAll('\\', '/');
  const r = await runArgv([wslExe(ctx), '-d', distro.name, '--', 'bash', mnt, '--commit', commit, '--non-interactive', '--skip-browser'], ctx, { timeoutMs: 1_800_000 });
  return r.exit === 0 ? { status: 'changed', records: [{ wsl: distro.name, exit: 0 }] } : { status: 'failed', summary: 'install.sh in ' + distro.name + ' exited ' + r.exit + ': ' + r.stderr.text.slice(-300), records: [] };
}

export const adapters = [
  lifecycleAdapter({
    id: 'hermes',
    commands: ['hermes'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '0.22.6',
    operations: {
      install: native,
      update: native,
      configure: notApplicable('~/.hermes/config.yaml and the profile are profile data, which load restores; hermes setup is the person\'s wizard', SOURCES.install),
      repair: unsupported('hermes doctor diagnoses but agenv runs no repair on the person\'s behalf; reinstall at the pinned release', SOURCES.readme),
      auth: userAuth({ instruction: 'sign in to your model provider yourself with hermes setup (or hermes setup --portal); agenv copies no credential', source: SOURCES.readme }),
      service: userAction({ instruction: 'set up the messaging gateway yourself with hermes gateway setup and hermes gateway start; it needs your bot tokens', source: SOURCES.readme }),
      uninstall: route({ os: ALL, manager: 'hermes', permissions: ['write-home'], source: SOURCES.updating, plan: () => [{ run: ['hermes', 'uninstall', '--yes'] }] }),
    },
  }),
  lifecycleAdapter({
    id: 'hermes-wsl',
    surface: 'environment',
    commands: ['wsl'],
    detect: detectWsl,
    sources: [SOURCES.wsl],
    defaultVersion: '0.22.6',
    operations: {
      install: route({ os: ['windows'], absentReason: 'WSL exists only on Windows; use the native hermes adapter on Linux and macOS', permissions: ['network'], source: SOURCES.wsl, plan: () => [], apply: wslInstallApply, verify: (d, { version }) => d.installed === true && d.route?.version === version }),
      update: notApplicable('inside WSL Hermes updates itself with hermes update, run by the person in the distribution', SOURCES.updating),
      configure: notApplicable('the distribution\'s ~/.hermes is the person\'s; agenv does not write into WSL', SOURCES.wsl),
      repair: unsupported('WSL repair belongs to Windows (wsl --update); agenv never restarts WSL', SOURCES.wsl),
      auth: userAuth({ instruction: 'run hermes setup inside your WSL distribution yourself', source: SOURCES.wsl }),
      service: userAction({ os: ['windows'], instruction: 'enable systemd in /etc/wsl.conf and run wsl --shutdown yourself before hermes gateway start; agenv never restarts WSL', source: SOURCES.wsl }),
      uninstall: userAction({ os: ['windows'], instruction: 'run hermes uninstall inside the distribution yourself', source: SOURCES.updating }),
    },
  }),
];
