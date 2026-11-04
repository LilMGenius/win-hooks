// Claude Code, through the routes Anthropic documents (https://code.claude.com/docs/en/setup).
// The native build is the default: its installer reads the version's manifest.json from
// downloads.claude.ai, checks the platform binary against that manifest's sha256, and has the binary
// install itself (claude install <version>) into ~/.local/bin with its versions under
// ~/.local/share/claude. agenv takes the same steps without piping a script: it fetches the manifest,
// downloads the binary through src/download.mjs against the manifest's digest, and runs it with
// claude install. Homebrew (cask claude-code), WinGet (Anthropic.ClaudeCode) and npm
// (@anthropic-ai/claude-code) are other routes a person may have chosen; agenv reads which one owns
// the copy that runs and never installs a second copy beside it, since each route updates itself.
//
// Signing in belongs to the person and the provider: agenv never stores, copies or moves a
// credential. auth reads claude auth status --json, which says whether this machine is signed in
// and through which provider route (Anthropic, Bedrock, Vertex), and names the recovery step.
// The Claude desktop app can put its own claude.exe on PATH on Windows; that copy is the desktop
// app, so detection reports it as a competing command and never starts it.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter, whichAll } from '../../src/adapters.mjs';
import { download } from '../../src/download.mjs';
import { freshLaunch, lifecycleAdapter, notApplicable, route, unsupported, userAuth, versionMatches } from '../../src/lifecycle.mjs';
import { run } from '../../src/runtime.mjs';

export const SOURCES = Object.freeze({
  setup: 'https://code.claude.com/docs/en/setup',
  troubleshooting: 'https://code.claude.com/docs/en/troubleshooting',
  auth: 'https://code.claude.com/docs/en/authentication',
  settings: 'https://code.claude.com/docs/en/settings',
});
export const RELEASES = 'https://downloads.claude.ai/claude-code-releases';

// claude --version prints "2.1.317 (Claude Code)"; anything else is not Claude Code.
export const parseVersion = (text) => String(text).match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?) \(Claude Code\)/)?.[1] ?? null;

export function platformKey(platform, arch, musl = false) {
  const a = arch === 'arm64' ? 'arm64' : 'x64';
  if (platform === 'win32') return 'win32-' + a;
  if (platform === 'darwin') return 'darwin-' + a;
  return 'linux-' + a + (musl ? '-musl' : '');
}

const lower = (p) => p.replaceAll('\\', '/').toLowerCase();

// Which route owns an installed copy, read from where it really lives.
export function routeOf(realPath, home) {
  const p = lower(realPath);
  const h = home ? lower(home).replace(/\/$/, '') : null;
  if (/\/anthropicclaude\/|\/windowsapps\/(?:claude|anthropic)|\/claude\.app\/contents\/(?!.*claude-code)/.test(p)) return 'desktop';
  if (h && (/^\/\.local\/bin\/claude(\.exe|\.cmd)?$/.test(p.slice(h.length)) && p.startsWith(h + '/') || p.startsWith(h + '/.local/share/claude/'))) return 'native';
  if (/\/node_modules\/@anthropic-ai\/claude-code\/|\/npm\/claude(\.cmd)?$/.test(p)) return 'npm';
  if (/\/caskroom\/claude-code\/|\/homebrew\/.*claude/.test(p)) return 'homebrew';
  if (/\/winget\/(packages|links)\//.test(p)) return 'winget';
  return null;
}

const baseDetect = commandAdapter({ id: 'claude-code', commands: ['claude'], parseVersion }).detect;

// Detection lists every claude on PATH with the route that owns it. A desktop-app command first
// on PATH is never started (it would open the app); it is reported, and the Claude Code copy
// behind it, if any, is the one that counts.
export async function detect(ctx) {
  const env = ctx.env ?? process.env;
  // Compared through the long real path: a home given as an 8.3 alias (RUNNER~1) never matches
  // the long path a resolved executable has.
  // A home that does not exist yet is compared as given; any other failure to resolve it is real.
  let home = ctx.home;
  try { home = realpathSync.native(ctx.home); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const found = await whichAll('claude', { env, platform: ctx.platform });
  const real = (f) => { try { return realpathSync.native(f); } catch { return f; } };
  const routes = found.map((f) => ({ path: f, route: routeOf(real(f), home) ?? routeOf(f, ctx.home) }));
  const desktop = routes.filter((r) => r.route === 'desktop');
  const usable = routes.filter((r) => r.route !== 'desktop');
  let obs;
  if (!usable.length) obs = { id: 'claude-code', installed: false, executable: usable.length ? null : false, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
  else {
    const dir = path.dirname(usable[0].path);
    const rest = env.PATH ?? env.Path ?? '';
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
    obs = await baseDetect({ ...ctx, env: { ...env, [key]: [dir, rest].join(ctx.platform === 'win32' ? ';' : ':') } });
    obs.ambiguities = obs.ambiguities.filter((a) => a.kind !== 'unknown-manager' && a.kind !== 'collision');
    if (obs.route) obs.route.manager = routeOf(obs.route.realPath, home) ?? routeOf(obs.route.path, ctx.home) ?? obs.route.manager;
    obs.candidates = usable.map((u) => ({ path: u.path, realPath: u.path, manager: u.route }));
    const owners = [...new Set(usable.map((u) => u.route ?? 'unknown'))];
    if (owners.length > 1) obs.ambiguities.push({ kind: 'collision', detail: usable.map((u) => u.path + ' (' + (u.route ?? 'unknown') + ')') });
    if (!obs.route?.manager) obs.ambiguities.push({ kind: 'unknown-manager', detail: obs.route?.realPath ?? usable[0].path });
  }
  if (desktop.length) obs.ambiguities.push({ kind: 'desktop-command', detail: desktop.map((d) => d.path), first: routes[0]?.route === 'desktop', reason: 'the Claude desktop app puts its own claude on PATH' + (routes[0]?.route === 'desktop' ? ' ahead of Claude Code, so a terminal starts the desktop app; move its entry after ~/.local/bin or remove it' : '') });
  return obs;
}

// Sign-in as Claude Code reports it, read with the person's own home and environment; nothing is
// read from or written to the credential store by agenv.
export async function authStatus(ctx, executable) {
  const r = await run({ executable, args: ['auth', 'status', '--json'], env: ctx.env ?? process.env, timeoutMs: 30_000 });
  let s = null;
  let unparsed = null;
  try { s = JSON.parse(r.stdout.text); } catch (e) { unparsed = e.message; }
  if (!s || typeof s.loggedIn !== 'boolean') return { status: 'failed', reason: 'claude auth status gave no answer: exit ' + (r.exit ?? r.error) + (unparsed ? '; its output was not JSON (' + unparsed + ')' : '') };
  const provider = s.apiProvider ?? 'firstParty';
  const recovery = {
    firstParty: 'run claude and sign in with /login, or claude auth login',
    bedrock: 'renew your AWS credentials for Bedrock; Claude Code reads them from the AWS SDK',
    vertex: 'renew your Google Cloud credentials (gcloud auth application-default login)',
  }[provider] ?? 'sign in again through the provider your settings name';
  return { status: s.loggedIn ? 'satisfied' : 'needs-auth', authenticated: s.loggedIn, method: s.authMethod ?? null, provider, recovery: s.loggedIn ? null : recovery, source: SOURCES.auth };
}

// The roots Claude Code keeps settings and session transcripts in, for src/collect.mjs:
// ~/.claude, or CLAUDE_CONFIG_DIR when the environment selects another; collectRecords resolves
// both, reads each real directory once and keeps one record per session identity.
export function recordSource(ctx, extraRoots = []) {
  return { id: 'claude-code', roots: [path.join(ctx.home, '.claude', 'projects'), ...extraRoots], envVar: 'CLAUDE_CONFIG_DIR', envSubdir: 'projects', pattern: /\.jsonl$/ };
}

async function manifest(ctx, version) {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchImpl(RELEASES + '/' + version + '/manifest.json', { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw Object.assign(new Error('the release manifest for ' + version + ' answered ' + res.status), { code: 'no-release' });
  return res.json();
}

// The native route, step by step as install.sh and install.ps1 take it.
async function nativeApply(ctx, { version }, { runArgv, runSteps }) {
  const key = platformKey(ctx.platform, ctx.arch, ctx.musl);
  const m = await manifest(ctx, version);
  const sha256 = m.platforms?.[key]?.checksum;
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) return { status: 'unsupported', summary: 'the ' + version + ' manifest names no ' + key + ' build', records: [] };
  const file = ctx.platform === 'win32' ? 'claude.exe' : 'claude';
  const got = await download({ url: RELEASES + '/' + version + '/' + key + '/' + file, sha256, cacheDir: ctx.cacheDir ?? path.join(ctx.home, '.cache', 'agenv', 'downloads'), fetchImpl: ctx.fetchImpl });
  let exe = got.path;
  if (ctx.platform !== 'win32') { const { chmodSync } = await import('node:fs'); chmodSync(exe, 0o755); }
  else {
    // Windows starts only a file named .exe; the cached copy is named by its digest.
    const { copyFileSync } = await import('node:fs');
    exe = got.path + '.exe';
    if (!existsSync(exe)) copyFileSync(got.path, exe);
  }
  const r = await runArgv([exe, 'install', version], ctx, { timeoutMs: 600_000 });
  const records = [{ fetched: RELEASES + '/' + version + '/manifest.json' }, { fetched: key + '/' + file, sha256 }, { executable: exe, args: ['install', version], exit: r.exit, status: r.status }];
  if (r.status !== 'satisfied') return { status: 'failed', summary: 'claude install ' + version + ' exited ' + (r.exit ?? r.error), records };
  // claude install leaves ~/.local/bin off PATH and only says so (measured 2026-11-03 on the clean
  // Windows guest: the user Path did not change), so agenv adds it, as that message asks.
  records.push(...(await runSteps([{ pathAdd: path.join(ctx.home, '.local', 'bin') }], ctx)));
  return { records };
}

// After an install or update a new terminal must start Claude Code itself at the pinned version,
// not the desktop app or another copy.
async function launched(after, { version }, ctx) {
  const l = await freshLaunch(ctx, 'claude');
  if (l.status !== 'satisfied') return false;
  if (routeOf(l.selected, ctx.home) === 'desktop') return false;
  after.launch = { selected: l.selected, version: parseVersion(l.versionText) };
  return versionMatches(after.launch.version, version);
}

const native = route({
  os: ['windows', 'macos', 'linux'], pin: 'exact', owner: 'native', permissions: ['network', 'path', 'write-home'],
  installRoot: '~/.local/bin/claude with versions in ~/.local/share/claude, for this user',
  integrity: 'the binary is checked against the sha256 in the release manifest.json, as the official installer does',
  source: SOURCES.setup, plan: () => [], apply: nativeApply, verify: launched,
});

export const adapters = [
  lifecycleAdapter({
    id: 'claude-code',
    commands: ['claude'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '2.1.317',
    operations: {
      install: native,
      update: native,
      configure: notApplicable('settings.json, CLAUDE.md, skills and plugins are profile files load writes when selected; credentials are never among them', SOURCES.settings),
      repair: unsupported('agenv does not repair Claude Code in place; claude doctor diagnoses it and the route that installed it reinstalls it', SOURCES.troubleshooting),
      auth: userAuth({ instruction: 'sign in yourself with claude auth login (or /login inside claude); agenv reads claude auth status and stores no credential', source: SOURCES.auth }),
      service: notApplicable('Claude Code runs no background service', SOURCES.setup),
      uninstall: unsupported("agenv does not remove Claude Code, which holds the person's sessions and settings", SOURCES.setup),
    },
  }),
];

