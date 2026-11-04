// Codex CLI (https://github.com/openai/codex). The README lists the standalone installer
// (curl ... install.sh | sh, irm ... install.ps1 | iex), npm (@openai/codex) and the Homebrew cask.
// agenv installs through npm, the one route that installs an exact version from a registry that
// checks each package against its published integrity hash, after Node (which brings npm); a copy
// the standalone installer or Homebrew owns is left to that route, since each updates itself, and
// is never shadowed by a second copy. Installed is not ready: after a launch at the pin, agenv
// observes three things separately and never infers one from another. Signed in is read from
// codex login status. The sandbox is read by running one harmless command inside codex sandbox, and
// a refusal there (on Windows CreateProcessAsUserW and token errors) is a sandbox denial, never a
// model or network fault. Inference is never claimed: --version and /models prove nothing about
// it, and agenv makes no paid request. The provider route (model_provider and its base URL in
// config.toml) is read and kept: install and update never write config.toml, and a route whose
// config changed underneath them is a failure.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { commandAdapter, launchCommand, whichAll } from '../../src/adapters.mjs';
import { freshLaunch, lifecycleAdapter, notApplicable, route, unsupported, userAuth, versionMatches } from '../../src/lifecycle.mjs';
import { probe, run } from '../../src/runtime.mjs';

export const SOURCES = Object.freeze({
  readme: 'https://github.com/openai/codex/blob/main/README.md',
  install: 'https://github.com/openai/codex/blob/main/docs/install.md',
  auth: 'https://developers.openai.com/codex/auth',
  sandbox: 'https://developers.openai.com/codex/security',
  config: 'https://developers.openai.com/codex/config-reference',
  npm: 'https://www.npmjs.com/package/@openai/codex',
});

// codex --version prints "codex-cli 0.166.0".
export const parseVersion = (text) => String(text).match(/codex-cli (\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/)?.[1] ?? null;

export const codexHome = (ctx) => (ctx.env ?? process.env).CODEX_HOME || path.join(ctx.home, '.codex');

const lower = (p) => p.replaceAll('\\', '/').toLowerCase();

// The route that owns a copy, read from where it really lives.
export function routeOf(realPath, ctx) {
  const p = lower(realPath);
  const home = lower(codexHome(ctx));
  if (p.startsWith(home + '/packages/standalone/') || /\/programs\/openai\/codex\/bin\//.test(p)) return 'standalone';
  if (/\/node_modules\/@openai\/codex\/|\/npm\/codex(\.cmd|\.ps1)?$/.test(p)) return 'npm';
  if (/\/caskroom\/codex\//.test(p)) return 'homebrew';
  if (/\/windowsapps\//.test(p)) return 'desktop';
  return null;
}

const baseDetect = commandAdapter({ id: 'codex', commands: ['codex'], parseVersion }).detect;

export async function detect(ctx) {
  const obs = await baseDetect(ctx);
  for (const c of obs.candidates) c.manager = routeOf(c.realPath, ctx) ?? routeOf(c.path, ctx) ?? c.manager;
  if (obs.route) obs.route.manager = routeOf(obs.route.realPath, ctx) ?? routeOf(obs.route.path, ctx) ?? obs.route.manager;
  obs.ambiguities = obs.ambiguities.filter((a) => a.kind !== 'unknown-manager' || !obs.route?.manager);
  const owners = [...new Set(obs.candidates.map((c) => c.manager ?? 'unknown'))];
  obs.ambiguities = obs.ambiguities.filter((a) => a.kind !== 'collision');
  if (owners.length > 1) obs.ambiguities.push({ kind: 'collision', detail: obs.candidates.map((c) => c.path + ' (' + (c.manager ?? 'unknown') + ')') });
  obs.providerRoute = providerRoute(ctx);
  return obs;
}

// model_provider and the [model_providers.<id>] base_url it names, read and never changed. Only the
// top-level keys and that one table are read; nothing else in the file leaves it.
export function providerRoute(ctx) {
  let text;
  try { text = readFileSync(path.join(codexHome(ctx), 'config.toml'), 'utf8'); } catch { return { configured: false, provider: 'openai', baseUrl: null, digest: null }; }
  let table = null;
  let provider = null;
  const tables = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const h = line.match(/^\[(.+)\]$/);
    if (h) { table = h[1]; continue; }
    const kv = line.match(/^([A-Za-z_]+)\s*=\s*"([^"]*)"/);
    if (!kv) continue;
    if (table === null && kv[1] === 'model_provider') provider = kv[2];
    const m = table?.match(/^model_providers\.("?)([^"]+)\1$/);
    if (m && kv[1] === 'base_url') tables[m[2]] = kv[2];
  }
  return { configured: true, provider: provider ?? 'openai', baseUrl: provider ? tables[provider] ?? null : null, digest: createHash('sha256').update(text).digest('hex') };
}

// Signed in as Codex itself reports it, with the person's own CODEX_HOME; agenv reads no
// credential file. The recovery step depends on the provider route the config selects.
export async function authStatus(ctx, executable) {
  const launch = await launchCommand(executable, ['login', 'status'], ctx);
  if (launch.ambiguity) return { status: 'failed', reason: launch.ambiguity.detail };
  const r = await run({ executable: launch.executable, args: launch.args, env: ctx.env ?? process.env, timeoutMs: 30_000 });
  const text = (r.stdout.text + '\n' + r.stderr.text).trim();
  const route = providerRoute(ctx);
  const loggedIn = r.exit === 0 && /logged in/i.test(text) && !/not logged in/i.test(text);
  const known = r.exit === 0 || /not logged in/i.test(text);
  if (!known) return { status: 'failed', reason: 'codex login status gave no answer: exit ' + (r.exit ?? r.error), provider: route.provider };
  const recovery = route.provider === 'openai' ? 'sign in yourself with codex login (ChatGPT account or API key)' : 'Codex uses the ' + route.provider + ' provider in config.toml; renew the credential that provider expects (its env_key or its own sign-in)';
  return { status: loggedIn ? 'satisfied' : 'needs-auth', authenticated: loggedIn, method: loggedIn ? text.split('\n')[0] : null, provider: route.provider, recovery: loggedIn ? null : recovery, source: SOURCES.auth };
}

const DENIAL = /CreateProcessAsUserW|CreateRestrictedToken|restricted token|sandbox(?:ing)? (?:is )?(?:not supported|unavailable|denied|failed)|seccomp|landlock|sandbox-exec|Operation not permitted|access is denied/i;

// One harmless command inside codex sandbox. Ready means it ran and printed its marker; a
// refusal is a sandbox denial; anything else is unverified. Never a model observation.
export async function sandboxReadiness(ctx, executable) {
  const marker = 'agenv-sandbox-ok';
  const inner = ctx.platform === 'win32' ? [path.join((ctx.env ?? process.env).SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'), '/d', '/c', 'echo', marker] : ['/bin/echo', marker];
  const launch = await launchCommand(executable, ['sandbox', '--', ...inner], ctx);
  if (launch.ambiguity) return { status: 'unverified', reason: launch.ambiguity.detail };
  const r = await probe(ctx.env ?? process.env, (env) => run({ executable: launch.executable, args: launch.args, env: { ...env, CODEX_HOME: codexHome(ctx) }, timeoutMs: 60_000 }));
  const text = r.stdout.text + '\n' + r.stderr.text;
  if (r.exit === 0 && text.includes(marker)) return { status: 'ready' };
  if (DENIAL.test(text)) return { status: 'sandbox-denied', reason: (text.match(DENIAL)?.[0] ?? 'refused') + ': the sandbox refused to start the command; this is not a model or network failure', source: SOURCES.sandbox };
  return { status: 'unverified', reason: 'codex sandbox exited ' + (r.exit ?? r.error) + ' without the marker' };
}

// The roots Codex keeps session transcripts in, for src/collect.mjs.
export function recordSource(ctx, extraRoots = []) {
  return { id: 'codex', roots: [path.join(ctx.home, '.codex', 'sessions'), ...extraRoots], envVar: 'CODEX_HOME', envSubdir: 'sessions', pattern: /\.jsonl$/ };
}

// npm's global bin directory, which must be on the PATH a fresh launch reads.
async function npmBin(ctx, runArgv) {
  const r = await runArgv(['npm', 'prefix', '-g'], ctx, { timeoutMs: 60_000 });
  const prefix = r.stdout.text.trim();
  if (r.status !== 'satisfied' || !path.isAbsolute(prefix)) return null;
  return ctx.platform === 'win32' ? prefix : path.join(prefix, 'bin');
}

async function npmApply(ctx, { version }, { runSteps, runArgv }) {
  const before = providerRoute(ctx).digest;
  const records = await runSteps([{ run: ['npm', 'install', '-g', '@openai/codex@' + version] }], ctx);
  const bin = await npmBin(ctx, runArgv);
  if (bin) records.push(...(await runSteps([{ pathAdd: bin }], ctx)));
  if (providerRoute(ctx).digest !== before) return { status: 'failed', summary: 'config.toml changed during the install; the provider route was not preserved', records };
  return { records, detail: { npmBin: bin } };
}

// A fresh launch must start Codex from npm at the pin, and config.toml must be as it was.
async function launched(after, { version }, ctx) {
  const l = await freshLaunch(ctx, 'codex');
  if (l.status !== 'satisfied') return false;
  after.launch = { selected: l.selected, version: parseVersion(l.versionText) };
  return versionMatches(after.launch.version, version);
}

const npm = route({
  os: ['windows', 'macos', 'linux'], manager: 'npm', managerFrom: 'node', requires: ['node'], owner: 'npm', pin: 'exact', permissions: ['network', 'path'],
  installRoot: "npm's global prefix (%APPDATA%\\npm on Windows), for this user",
  integrity: 'npm checks the package tarball against the registry integrity hash',
  source: SOURCES.npm, plan: () => [], apply: npmApply, verify: launched,
});

export const adapters = [
  lifecycleAdapter({
    id: 'codex',
    commands: ['codex'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '0.166.0',
    operations: {
      install: npm,
      update: npm,
      configure: notApplicable('config.toml, AGENTS.md, skills and plugins are profile files load writes when selected; auth.json never is', SOURCES.config),
      repair: unsupported('agenv does not repair Codex in place; codex doctor diagnoses it and the route that installed it reinstalls it', SOURCES.install),
      auth: userAuth({ instruction: 'sign in yourself with codex login; agenv reads codex login status and stores no credential', source: SOURCES.auth }),
      service: notApplicable('agenv manages no Codex app-server service; the app that starts it owns it', SOURCES.readme),
      uninstall: unsupported("agenv does not remove Codex, which holds the person's sessions and settings", SOURCES.install),
    },
  }),
];

