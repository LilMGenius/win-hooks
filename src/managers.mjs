// Argument arrays for the package managers the official install pages name, and the read-only
// queries that say which version a manager would install. A route builds its steps from these so
// every adapter spells winget, apt and Homebrew the same way.
import path from 'node:path';
import { whichAll } from './adapters.mjs';
import { run } from './runtime.mjs';

export const WINGET_HINT = 'winget comes with App Installer from the Microsoft Store (https://learn.microsoft.com/windows/package-manager/winget/)';
export const BREW_HINT = 'install Homebrew as https://brew.sh describes';
export const APT_HINT = 'this route needs a Debian or Ubuntu system with apt';

export function winget(verb, id, version) {
  return [{ run: ['winget', verb, '--id', id, '--exact', '--version', version, '--source', 'winget', '--silent', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity'] }];
}

// apt changes the system, so it runs as root: directly when agenv already is, otherwise through
// sudo -n, which fails at once instead of waiting on a password prompt nobody sees.
export function asRoot(ctx, argv) {
  const uid = ctx.uid ?? process.getuid?.();
  return uid === 0 ? argv : ['sudo', '-n', ...argv];
}

// The package index is refreshed first, as Ubuntu documents (apt update, then apt install): a
// machine restored from an older image names package files the mirror has since replaced, and
// installing from that index fails with 404 (measured 2026-11-03 on the clean Ubuntu 24.04 guest).
export function apt(ctx, pkg, { upgrade = false } = {}) {
  const env = { DEBIAN_FRONTEND: 'noninteractive' };
  return [{ run: asRoot(ctx, ['apt-get', 'update']), env }, { run: asRoot(ctx, ['apt-get', 'install', '-y', '--no-install-recommends', ...(upgrade ? ['--only-upgrade'] : []), pkg]), env }];
}

export function brew(verb, name, { cask = false } = {}) {
  return [{ run: ['brew', verb, ...(cask ? ['--cask'] : []), name] }];
}

async function query(ctx, argv) {
  const [exe] = await whichAll(argv[0], { env: ctx.env ?? process.env, platform: ctx.platform });
  if (!exe || /\.(cmd|bat)$/i.test(exe)) return null;
  const r = await run({ executable: exe, args: argv.slice(1), env: ctx.env ?? process.env, timeoutMs: 60_000 });
  return r.status === 'satisfied' ? r.stdout.text : null;
}

// Debian version 1:2.43.0-1ubuntu7.3 is upstream 2.43.0: the epoch and the packaging revision go.
export function upstreamOf(debianVersion) {
  if (!debianVersion || debianVersion === '(none)') return null;
  return debianVersion.replace(/^\d+:/, '').replace(/-[^-]*$/, '').replace(/[+~].*$/, '');
}

export async function aptCandidate(ctx, pkg) {
  const text = await query(ctx, ['apt-cache', 'policy', pkg]);
  return upstreamOf(text?.match(/Candidate:\s*(\S+)/)?.[1] ?? null);
}

export async function brewStable(ctx, name, { cask = false } = {}) {
  const text = await query(ctx, ['brew', 'info', '--json=v2', ...(cask ? ['--cask'] : []), name]);
  if (!text) return null;
  const info = JSON.parse(text);
  return cask ? info.casks?.[0]?.version ?? null : info.formulae?.[0]?.versions?.stable ?? null;
}

// Whether winget can install exactly this version of a package.
export async function wingetOffers(ctx, id, version) {
  const [exe] = await whichAll('winget', { env: ctx.env ?? process.env, platform: ctx.platform });
  if (!exe) return false;
  const r = await run({ executable: exe, args: ['show', '--id', id, '--exact', '--version', version, '--source', 'winget', '--disable-interactivity'], env: ctx.env ?? process.env, timeoutMs: 120_000 });
  return r.status === 'satisfied';
}

// Where a vendor archive agenv unpacks for this user lives.
export const archiveRoot = (ctx, id, version) => path.join(ctx.installRoot ?? path.join(ctx.home, '.local', 'share', 'agenv', 'tools'), id, 'v' + version);

// The Windows tar (bsdtar) unpacks zip archives; System32 is named so a PATH change cannot swap it.
export const windowsTar = (ctx) => path.join((ctx.env ?? process.env).SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');

export const userToolRoot = (ctx, id, version) => path.join(ctx.home, '.local', 'share', 'agenv', 'tools', id, 'v' + version);

