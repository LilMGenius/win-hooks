// Every list section of a profile manifest on save and load. Until this module the lists (npm
// globals, PATH entries, git config, Claude and Codex plugins, skill packages and links, package
// manager lists, VS Code extensions, MCP servers, ChatGPT connectors, Chrome extensions, the
// user environment) were read only by scripts/bootstrap.ps1 and written only by
// scripts/snapshot.ps1, so agenv load never planned them and agenv save never refreshed them.
// The readers, the install arguments and what counts as present are ported from those scripts:
// bootstrap.ps1 steps 2, 3, 4, 7, 8 and 9 and snapshot.ps1's list steps in this repository, and
// Get-PackageManagers, Get-McpServerLines, Get-ChromeExtensionLines and Get-ChatGptConnectors in
// the interim repository's scripts/common.ps1 at 3c8a77a, which holds the newer readers.
// A list item becomes one load action that runs its owner tool's own command (npm, claude,
// codex, the skills CLI, code, gh, git, uv and the rest), soft-ordered after every tool action of
// the same load, and is verified afterwards by reading the list again; save reads each list from
// the machine and proposes the change in its preview. COVERAGE names, for every top-level
// section a manifest may carry, what save and load do with it or why they do nothing, and
// uncovered() reports a section neither names, so a new section can no longer go unnoticed.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchCommand, whichAll } from './adapters.mjs';
import { freshPath, freshWhich, runSteps } from './lifecycle.mjs';
import { capture as captureKeepRunning, desiredTask, orphans, readEntry, realHost, taskDifferences, taskXml } from './platform/keep-running.mjs';
import { isOwnHome } from './platform/own-user.mjs';
import { expandTokens, run } from './runtime.mjs';
import { codeLauncher } from '../adapters/vscode/adapter.mjs';

const handled = (how) => ({ how });
const excluded = (reason) => ({ excluded: reason });

// What save and load do with each top-level section, or why they do nothing. A section a manifest
// carries that is missing here, or whose save or load is missing, is reported by uncovered().
export const COVERAGE = Object.freeze({
  $comment: { save: excluded('a JSON comment, not machine state'), load: excluded('a JSON comment, not machine state') },
  files: { save: handled('src/save.mjs capture'), load: handled('src/load.mjs file actions') },
  dirs: { save: handled('src/save.mjs capture'), load: handled('src/load.mjs file actions') },
  tools: { save: handled('agenv save --select pins (withTools in src/commands/init.mjs)'), load: handled('planTools in src/lifecycle.mjs') },
  held: { save: handled('withHeldAndKeys in src/commands/save.mjs'), load: excluded('a held record lives only in the data root; no program on the machine reads it from a live path') },
  signingKeys: { save: handled('exportSigning in src/signing.mjs'), load: handled('the signing-keys action in src/load.mjs') },
  env: { save: excluded('the manifest owns these values and their home tokens; snapshot.ps1 never read them back from a machine'), load: handled('lists: user environment variables') },
  npmGlobals: { save: handled('lists: npm ls -g'), load: handled('lists: npm install -g at the pinned version') },
  pathEntries: { save: excluded('a PATH holds entries from every installer, so an entry joins the profile on purpose; snapshot.ps1 never read PATH back'), load: handled('lists: user PATH') },
  git: { save: excluded('the identity a person declares; snapshot.ps1 never read git config back, and a machine may carry values another profile should not get'), load: handled('lists: git config --global and gpg.program') },
  claudePlugins: { save: handled('lists: enabledPlugins of configs/claude/settings.json'), load: handled('lists: claude plugin marketplace add, claude plugin install') },
  codexPlugins: { save: handled('lists: [plugins] tables of configs/codex/config.toml and codex plugin list'), load: handled('lists: codex plugin add for remote plugins; enabled ones return with config.toml') },
  mcpServers: { save: handled('lists: one line per server of each source config'), load: excluded('the servers return with the source config files, which load writes as files') },
  chatgptConnectors: { save: handled('lists: the tool list Codex caches for the signed-in account'), load: handled('lists: each missing connector is planned for a person to reconnect') },
  chromeExtensions: { save: handled('lists: the named Chrome profile'), load: handled('lists: each missing extension is planned for a person to install from its store page') },
  skillPackages: { save: excluded('a source joins on purpose; the skills lock also lists sources added by hand, which skillInstall.note says are not restored'), load: handled('lists: the skills CLI with skillInstall.args') },
  skillInstall: { save: excluded('settings of skillPackages, written by a person'), load: handled('lists: read by the skillPackages handler') },
  skillLinks: { save: excluded('checkouts a person names on purpose'), load: handled('lists: scripts/link-skills.mjs --link-mode junction --prune') },
  ghExtensions: { save: handled('lists: gh extension list'), load: handled('lists: gh extension install') },
  packageLists: { save: handled('lists: one reader per package manager'), load: handled('lists: one installer per package manager') },
  vscodeExtensions: { save: handled('lists: code --list-extensions'), load: handled('lists: code --install-extension') },
  desktopApps: { save: excluded('a detection list: each app installs through its tool adapter and its settings return as files'), load: excluded('bootstrap.ps1 only printed whether each was found; the tools section installs them') },
  cliProxyApi: { save: excluded('settings the cli-proxy-api adapter and its service task read; the release is pinned under tools'), load: excluded('settings the cli-proxy-api adapter and its service task read; the release is pinned under tools') },
  opencodex: { save: excluded('settings the opencodex adapter reads; the package is pinned under tools'), load: excluded('settings the opencodex adapter reads; the package is pinned under tools') },
  keepRunning: { save: handled('lists: each task this list registered that the profile lacks joins it (src/platform/keep-running.mjs)'), load: handled('lists: the hidden agenv-<id> logon task, a start until its health answers, and removal of a task whose entry left') },
  derived: { save: excluded('a record of what re-installs reproduce, never captured'), load: excluded('a record of what re-installs reproduce; bootstrap.ps1 step 8b (slides-grab install-runtime) has no agenv port yet') },
});

const get = (obj, dotted) => dotted.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
const norm = (s) => String(s).toLowerCase();

// The sections of profile that neither save nor load handles and no exclusion explains, as
// '<section> (save|load)'; packageLists keys need a list handler each, to pass verification.
export function uncovered(profile) {
  const out = [];
  for (const key of Object.keys(profile ?? {})) {
    const c = COVERAGE[key];
    for (const dir of ['save', 'load']) if (!c?.[dir] || !(c[dir].how || c[dir].excluded)) out.push(key + ' (' + dir + ')');
  }
  for (const sub of Object.keys(profile?.packageLists ?? {})) if (!LISTS.some((l) => l.key === 'packageLists.' + sub)) out.push('packageLists.' + sub + ' (save) (load)');
  return out;
}

// --- starting the programs that own each list -----------------------------------------------

const ownHome = isOwnHome;
const pathKey = (env) => Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';

// fresh: a command not on this process's PATH is looked up the way a new terminal would, which
// finds a manager an earlier action of the same load installed; only for a run on this user's home.
async function locate(ctx, command, fresh) {
  const [file] = await whichAll(command, { env: ctx.env ?? process.env, platform: ctx.platform });
  if (file) return { file, fresh: false };
  if (!fresh || (!ctx.freshWhich && !ownHome(ctx.home))) return null;
  const f = await freshWhich(command, ctx).catch(() => null);
  return f ? { file: f, fresh: true } : null;
}

async function exec(ctx, argv, { fresh = false, timeoutMs = 180_000, env = {} } = {}) {
  const at = await locate(ctx, argv[0], fresh);
  if (!at) return { missing: true, status: 'failed', reason: argv[0] + ' is not on PATH' };
  // VS Code's code.cmd starts Code.exe as Node on its CLI script, which the npm shim rules do not read.
  const l = (argv[0] === 'code' ? await codeLauncher(at.file, argv.slice(1)) : null) ?? (await launchCommand(at.file, argv.slice(1), ctx));
  if (l.ambiguity) return { status: 'failed', reason: argv[0] + ' resolves to a batch file agenv starts only through a known shim: ' + l.ambiguity.detail };
  const base = { ...(ctx.env ?? process.env), ...(l.env ?? {}), ...env };
  const k = pathKey(base);
  if (at.fresh) base[k] = path.dirname(at.file) + path.delimiter + (base[k] ?? '');
  // A manager starts programs of its own (npx runs git, claude clones with git), so its PATH also
  // holds every folder a new terminal would, for a program an earlier action of this load installed.
  if (fresh && (ctx.freshPath || ownHome(ctx.home))) {
    const more = await freshPath(ctx).catch(() => null);
    if (more) { const have = new Set(String(base[k] ?? '').split(path.delimiter).map(norm)); base[k] = [base[k], ...more.split(path.delimiter).filter((d) => d && !have.has(norm(d)))].filter(Boolean).join(path.delimiter); }
  }
  const r = await run({ executable: l.executable, args: l.args, env: base, timeoutMs });
  return { status: r.status, exit: r.exit, text: r.stdout.text, err: r.stderr.text, reason: r.status === 'satisfied' ? null : path.basename(argv[0]) + ' ' + argv.slice(1, 3).join(' ') + ' exited ' + (r.exit ?? r.error) + ': ' + (r.stderr.text || r.stdout.text).trim().slice(-300) };
}

const lines = (text) => String(text ?? '').split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

// A reader returns { ok: true, have: [...] } or { ok: false, reason }. It looks its program up the
// way an install does, so the read after an install finds a program the same load put on PATH
// after agenv started.
const fromCommand = (argv, parse, opts = {}) => async (ctx) => {
  const r = await exec(ctx, argv, { fresh: true, timeoutMs: opts.timeoutMs, env: opts.env?.(ctx) });
  if (r.missing) return { ok: false, missing: true, reason: argv[0] + ' is not on PATH' };
  if (r.status !== 'satisfied') return { ok: false, reason: r.reason };
  try { return { ok: true, have: parse(r.text) }; } catch (e) { return { ok: false, reason: argv.join(' ') + ' printed something agenv cannot read: ' + e.message }; }
};

// pnpm refuses every global command while its global bin folder is off PATH, so its calls put the
// folder pnpm names there (Invoke-WithPnpmBin in the interim common.ps1).
const pnpmEnv = (ctx) => {
  const env = ctx.env ?? process.env;
  const home = env.PNPM_HOME ?? (ctx.platform === 'win32' ? path.join(env.LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local'), 'pnpm') : ctx.platform === 'darwin' ? path.join(ctx.home, 'Library', 'pnpm') : path.join(ctx.home, '.local', 'share', 'pnpm'));
  const k = pathKey(env);
  return { [k]: path.join(home, 'bin') + path.delimiter + home + path.delimiter + (env[k] ?? '') };
};

// winget export is the inventory winget itself can reinstall from; a package from a source other
// than winget keeps the source as a prefix.
async function readWinget(ctx) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-winget-'));
  try {
    const out = path.join(dir, 'export.json');
    const r = await exec(ctx, ['winget', 'export', '--output', out, '--accept-source-agreements', '--disable-interactivity'], { fresh: true, timeoutMs: 300_000 });
    if (r.missing) return { ok: false, missing: true, reason: 'winget is not on PATH' };
    if (!existsSync(out)) return { ok: false, reason: r.reason ?? 'winget export wrote no file' };
    return { ok: true, have: (readJson(out).Sources ?? []).flatMap((s) => (s.Packages ?? []).map((p) => (s.SourceDetails?.Name === 'winget' ? p.PackageIdentifier : s.SourceDetails?.Name + ':' + p.PackageIdentifier))) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// --- MCP servers, ChatGPT connectors and Chrome extensions, read from files ------------------

// One line per MCP server a host's config declares: name, transport and what it runs (the
// executable's file name, plus the package a runner such as npx fetches) or the address without its
// query (Get-McpServerLines in the interim common.ps1).
export function mcpServerLines(text, file) {
  const line = (name, command, args, url, transport) => {
    if (url) return name + ' ' + (transport === 'sse' ? 'sse' : 'http') + ' ' + String(url).replace(/\?.*$/, '');
    const leaf = String(command ?? '').split(/[\\/]/).pop();
    const pkg = /^(npx|bunx|uvx|pnpx)(\.cmd|\.exe)?$/i.test(leaf) ? (args ?? []).find((a) => !/^-/.test(String(a))) : null;
    return [name, 'stdio', leaf, pkg].filter(Boolean).join(' ');
  };
  if (/\.toml$/i.test(file)) {
    const str = String.raw`"((?:[^"\\]|\\.)*)"|'([^']*)'`;
    const value = (m) => (m[1] !== undefined ? m[1].replaceAll('\\\\', '\\') : m[2]);
    return [...text.matchAll(/^\[mcp_servers\.([^\].]+)\]\r?\n((?:(?!^\[)[\s\S])*)/gm)].map((m) => {
      const body = m[2];
      const field = (k) => { const f = body.match(new RegExp('^' + k + '\\s*=\\s*(?:' + str + ')', 'm')); return f ? value(f) : null; };
      const argsBody = body.match(/^args\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? '';
      return line(m[1], field('command'), [...argsBody.matchAll(new RegExp(str, 'g'))].map(value), field('url'), '');
    });
  }
  const json = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (json.mcp) return Object.entries(json.mcp).map(([n, s]) => { const cmd = [].concat(s.command ?? []); return line(n, cmd[0], cmd.slice(1), s.url, s.type); });
  return Object.entries(json.mcpServers ?? {}).map(([n, s]) => line(n, s.command, s.args ?? [], s.httpUrl ?? s.url, s.type));
}

// Connectors the signed-in ChatGPT account has connected, from the newest tool list Codex caches;
// OpenAI's own built-in connectors are left out (Get-ChatGptConnectors).
function readConnectors(ctx) {
  const dir = path.join((ctx.env ?? process.env).CODEX_HOME ?? path.join(ctx.home, '.codex'), 'cache', 'codex_apps_tools');
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!files.length) return { ok: false, reason: 'no Codex apps cache at ' + dir + '; sign in to Codex first' };
  const newest = files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  const tools = readJson(newest).tools ?? [];
  return { ok: true, have: [...new Set(tools.filter((t) => t.connector_id && !String(t.connector_id).startsWith('connector_openai_')).map((t) => String(t.connector_name).replace(/["\\]/g, '')))] };
}

// The extensions of the Chrome profile Chrome shows under a name, as "<id> <name>"; built-in and
// component ones (no manifest, or location 5 or 10) come with Chrome (Get-ChromeExtensionLines).
function readChrome(ctx, profileName) {
  const env = ctx.env ?? process.env;
  const userData = ctx.platform === 'win32' ? path.join(env.LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local'), 'Google', 'Chrome', 'User Data') : ctx.platform === 'darwin' ? path.join(ctx.home, 'Library', 'Application Support', 'Google', 'Chrome') : path.join(ctx.home, '.config', 'google-chrome');
  const localState = path.join(userData, 'Local State');
  if (!existsSync(localState)) return { ok: false, reason: 'no Chrome user data at ' + userData };
  const profiles = readJson(localState).profile?.info_cache ?? {};
  const dir = Object.keys(profiles).find((d) => profiles[d]?.name === profileName);
  if (!dir) return { ok: false, reason: 'no Chrome profile named ' + profileName };
  const settings = {};
  for (const f of ['Preferences', 'Secure Preferences']) {
    const p = path.join(userData, dir, f);
    if (existsSync(p)) Object.assign(settings, readJson(p).extensions?.settings ?? {});
  }
  return { ok: true, have: Object.keys(settings).filter((id) => settings[id]?.manifest && ![5, 10].includes(settings[id].location)).map((id) => id + ' ' + String(settings[id].manifest.name).replace(/["\\]/g, '')) };
}

// --- the user environment and PATH -----------------------------------------------------------

const POWERSHELL = () => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const winKey = (dir) => String(dir).trim().replace(/[\\/]+$/, '').replaceAll('/', '\\').toLowerCase();

// User-scope variables, read and written through .NET as Set-UserEnv in common.ps1 does, which also
// tells running programs the environment changed. Names and the value travel in variables, never
// in the command text. ctx.userEnv stands in for the registry in tests.
async function userEnvGet(ctx, names) {
  if (ctx.userEnv) return Object.fromEntries(names.map((n) => [n, ctx.userEnv.get(n) ?? null]));
  const script = "$o=@{}; foreach($n in ($env:AGENV_NAMES -split ',')){ $o[$n]=[Environment]::GetEnvironmentVariable($n,'User') }; $o | ConvertTo-Json -Compress";
  const r = await run({ executable: POWERSHELL(), args: ['-NoProfile', '-NonInteractive', '-Command', script], env: { ...process.env, AGENV_NAMES: names.join(',') }, timeoutMs: 60_000 });
  if (r.status !== 'satisfied') throw new Error('reading the user environment failed: ' + r.stderr.text.slice(-300));
  return JSON.parse(r.stdout.text.trim() || '{}');
}
async function userEnvSet(ctx, name, value) {
  if (ctx.userEnv) return ctx.userEnv.set(name, value);
  if (!ownHome(ctx.home)) throw new Error('refusing to change the user environment for a run acting on another home: ' + ctx.home);
  const r = await run({ executable: POWERSHELL(), args: ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::SetEnvironmentVariable($env:AGENV_NAME, $env:AGENV_VALUE, 'User')"], env: { ...process.env, AGENV_NAME: name, AGENV_VALUE: value }, timeoutMs: 60_000 });
  if (r.status !== 'satisfied') throw new Error('setting ' + name + ' failed: ' + r.stderr.text.slice(-300));
}

// Whether a directory is on the PATH a new terminal reads: the user PATH on Windows, the marked
// startup block on POSIX (src/platform). ctx.userPath stands in for the Windows registry in tests.
async function onUserPath(ctx, dir) {
  if (ctx.platform === 'win32') {
    const value = ctx.userPath ? ctx.userPath() : (await import('./platform/windows-path.mjs')).readPath().user.value;
    return String(value ?? '').split(';').some((e) => e.trim() && winKey(e) === winKey(dir));
  }
  const { planPosixPath } = await import('./platform/posix-path.mjs');
  return planPosixPath({ platform: ctx.platform, home: ctx.home, dir, shell: (ctx.env ?? process.env).SHELL }).status === 'satisfied';
}

// --- the lists -------------------------------------------------------------------------------

// Each list: key is its dotted manifest path; items(profile, ctx) are the entries the profile
// declares, each with the id compared against the machine; read(ctx, profile) is what the machine
// holds; apply(ctx, entry) adds one entry; save(ctx, view) is what the manifest should hold after a
// save, or absent when save leaves the list to a person.
const item = (list, id, extra = {}) => ({ list, item: id, ...extra });
const npmName = (spec) => spec.slice(0, spec.lastIndexOf('@'));
const npmVersion = (spec) => spec.slice(spec.lastIndexOf('@') + 1);
// okExits: exit codes the program uses to say the entry is already there. gapExits: exit codes that
// name a defect outside this machine, reported as that gap with its cause.
const manager = (key, argvOf, { owner = null, operation = 'configure', resource = (id) => 'package:' + key + '/' + id, env = null, timeoutMs = 900_000, okExits = [], gapExits = {} } = {}) => ({ owner, operation, resource, timeoutMs, async apply(ctx, entry) {
  const r = await exec(ctx, argvOf(entry), { fresh: true, timeoutMs, env: env?.(ctx) });
  if (okExits.includes(r.exit)) return { ...r, status: 'satisfied' };
  return gapExits[r.exit] ? { ...r, gap: gapExits[r.exit](entry) } : r;
} });

const wingetId = (p) => (p.includes(':') ? p.split(/:(.*)/s) : ['winget', p]);
// winget export leaves out some installed packages (measured 2026-11-06 on the clean guest:
// Unity.Unity.6000, SlackTechnologies.Slack and Anthropic.Claude installed and absent from it), so
// an entry export does not show is asked of winget list by its id before it counts as missing.
async function wingetHas(ctx, p) {
  const [source, id] = wingetId(p);
  // A list manager's package counts as there when its program already runs here, however it was
  // installed (see managerEntries), so the source machine never gets a second copy from winget.
  const exe = Object.values(PACKAGE_LISTS).map((m) => m.exe).find((x) => x !== 'winget' && ownsId(x, id));
  if (exe && (await locate(ctx, exe, true))) return true;
  const r = await exec(ctx, ['winget', 'list', '--id', id, '--exact', '--source', source, '--accept-source-agreements', '--disable-interactivity'], { fresh: true, timeoutMs: 120_000 });
  return r.status === 'satisfied' && norm(r.text).includes(norm(id));
}
const sourceKey = (s) => norm(String(s).replace(/\.git$/i, '').replace(/\/+$/, ''));

// A package another selected tool's adapter installs through npm (opencodex, codex, opencode) is
// pinned under tools, so npmGlobals leaves it to that adapter and two pins never fight.
export function toolOwnedPackages(profile, registry, ctx) {
  const owned = new Map();
  for (const t of profile.tools ?? []) {
    const a = registry?.get?.(t.id);
    for (const s of a?.sources ?? []) { const m = String(s).match(/npmjs\.com\/package\/((?:@[^/]+\/)?[^/?#]+)/); if (m) owned.set(m[1], t.id); }
    for (const d of a?.operations?.install ?? []) {
      let steps = [];
      // A route whose plan needs more of the machine than ctx gives names no package here.
      try { steps = d.supported && d.kind === 'route' ? d.plan(ctx, { version: t.version ?? '0.0.0' }) : []; } catch { steps = []; }
      for (const s of steps) if (s.run?.[0] === 'npm' && s.run[1] === 'install') for (const spec of s.run.slice(3)) owned.set(npmName(spec) || spec, t.id);
    }
  }
  return owned;
}

const PACKAGE_LISTS = {
  // A uv tool runs in an environment of one Python; it is saved as '<name> python=<major.minor>' from uv tool
  // list --show-python and installed on that Python, since another one may have no wheel for its native
  // dependencies (measured 2026-11-06 on the clean guest: graphifyy and rembg failed building tree-sitter and
  // scikit-image without C++ tools). An entry saved before that, the name alone, is the tool by name.
  uvTools: { exe: 'uv', name: (x) => x.split(' ')[0], read: fromCommand(['uv', 'tool', 'list', '--show-python'], (t) => lines(t).filter((l) => /^[A-Za-z0-9]/.test(l)).map((l) => { const py = l.match(/\[CPython (\d+\.\d+)/)?.[1]; return l.split(' ')[0] + (py ? ' python=' + py : ''); })), install: (p) => { const [name, ...rest] = p.split(' '); const py = rest.find((x) => x.startsWith('python='))?.slice(7); return ['uv', 'tool', 'install', name, ...(py ? ['--python', py] : [])]; } },
  rustupToolchains: { exe: 'rustup', read: fromCommand(['rustup', 'toolchain', 'list'], (t) => lines(t).map((l) => l.split(' ')[0])), install: (p) => ['rustup', 'toolchain', 'install', p] },
  chocoPackages: { exe: 'choco', read: fromCommand(['choco', 'list', '--limit-output'], (t) => lines(t).map((l) => l.split('|')[0]).filter((n) => n !== 'chocolatey')), install: (p) => ['choco', 'install', '-y', p] },
  dotnetTools: { exe: 'dotnet', read: fromCommand(['dotnet', 'tool', 'list', '-g'], (t) => lines(t).slice(2).map((l) => l.split(/\s+/)[0])), install: (p) => ['dotnet', 'tool', 'install', '-g', p] },
  bunGlobals: { exe: 'bun', read: fromCommand(['bun', 'pm', 'ls', '-g'], (t) => lines(t).map((l) => l.match(/^[^\w@]+\s(@?[^@\s]+)@\S+$/)?.[1]).filter(Boolean)), install: (p) => ['bun', 'add', '-g', p] },
  pnpmGlobals: { exe: 'pnpm', env: pnpmEnv, read: fromCommand(['pnpm', 'ls', '-g', '--depth=0', '--json'], (t) => [].concat(JSON.parse(t)).flatMap((x) => Object.keys(x?.dependencies ?? {})), { env: pnpmEnv }), install: (p) => ['pnpm', 'add', '-g', p] },
  // An editor-sized package outlasts the 15 minutes other managers get: measured 2026-11-06 on the
  // clean Windows guest, winget took 36 minutes for Unity.Unity.6000 (22 to download 3.85 GB, 14 for
  // its silent installer to write 16 GB), all of it progress, so winget gets 90. An install that
  // finds the package already there and nothing newer exits 0x8A15002B (UPDATE_NOT_APPLICABLE). One
  // whose download does not match its own manifest's hash exits 0x8A150011 (INSTALLER_HASH_MISMATCH),
  // a defect of that manifest in winget-pkgs that an admin run may not override (measured 2026-11-06:
  // Bandisoft.Bandizip on the clean guest).
  wingetPackages: { exe: 'winget', read: readWinget, confirm: wingetHas, okExits: [0x8a15002b], gapExits: { [0x8a150011]: (e) => 'upstream-manifest: the winget-pkgs manifest of ' + e.item + ' names an installer hash its download does not match; it installs once that manifest is fixed upstream' }, timeoutMs: 90 * 60_000, install: (p) => { const [source, id] = wingetId(p); return ['winget', 'install', '--id', id, '--exact', '--source', source, '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity']; } },
  condaEnvs: { exe: 'conda', read: fromCommand(['conda', 'env', 'list', '--json'], (t) => Object.entries(JSON.parse(t).envs_details ?? {}).filter(([, v]) => !v.base).map(([p, v]) => v.name || path.basename(p))), install: null },
};

// --- keepRunning: the programs a person keeps running across reboots ------------------------

// The machine as keepRunning reads it: ctx.keepRunningHost in a test, else Task Scheduler and the
// entries' own programs (src/platform/keep-running.mjs realHost).
function keepHost(ctx) {
  return ctx.keepRunningHost ?? (ctx.keepRunningHost = realHost(ctx, {
    exec: (argv, o) => exec(ctx, argv, o),
    locate: (c) => locate(ctx, c, true),
    run,
    writeTemp: (name, bytes) => { const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-task-')); const f = path.join(dir, name); writeFileSync(f, bytes); return f; },
  }));
}
const keepEntries = (p, ctx) => (Array.isArray(p.keepRunning) ? p.keepRunning : []).map((raw) => readEntry(raw, { home: ctx.home, platform: ctx.platform }));
const registers = (e, ctx) => !e.error && !e.ownedBy && ctx.platform === 'win32';
const REMOVE = 'remove ';

async function readKeepRunning(ctx, p, { health = true } = {}) {
  const entries = keepEntries(p, ctx).filter((e) => !e.error);
  const host = keepHost(ctx);
  const tasks = ctx.platform === 'win32' ? await host.tasks(entries.flatMap((e) => e.replaces)) : [];
  const launcher = entries.some((e) => registers(e, ctx)) ? host.launcher(ctx.home) : null;
  const programs = {};
  const answers = {};
  for (const e of entries) {
    if (registers(e, ctx)) programs[e.id] = await host.resolve(e.start[0]);
    if (health && e.health && (e.ownedBy || ctx.platform === 'win32')) answers[e.id] = await host.health(e.health);
  }
  return { ok: true, have: tasks, tasks, launcher, programs, answers };
}

// Whether one entry is as the profile wants it, and why not.
function keepState(e, r) {
  if (e.remove) return r.tasks.some((t) => t.name === e.remove) ? { ok: false, why: e.remove + ' is registered and its entry left the profile' } : { ok: true };
  const answer = e.health ? r.answers[e.id] : { ok: true };
  if (e.ownedBy) return answer?.ok ? { ok: true } : { ok: false, owned: true, why: e.id + ' does not answer ' + e.health.join(' ') + (answer?.reason ? ' (' + answer.reason + ')' : '') + '; ' + e.ownedBy + ' keeps it running, so agenv registers nothing for it' };
  const program = r.programs[e.id];
  if (!program) return { ok: false, missing: true, why: e.start[0] + ' is not on PATH, so the task for ' + e.id + ' has no program to start' };
  const diff = taskDifferences(r.tasks.find((t) => t.name === e.name), desiredTask(e, program, r.launcher.path));
  if (diff.length) return { ok: false, why: e.name + ': ' + diff.join(', ') };
  if (!r.launcher.current) return { ok: false, why: 'the hidden launcher ' + r.launcher.path + ' is missing or differs from the product copy' };
  if (!answer?.ok) return { ok: false, why: e.id + ' does not answer ' + e.health.join(' ') + (answer?.reason ? ' (' + answer.reason + ')' : '') };
  const left = e.replaces.filter((n) => r.tasks.some((t) => t.name === n));
  if (left.length) return { ok: false, why: e.name + ' replaces ' + left.join(', ') + ', still registered' };
  return { ok: true };
}

async function applyKeepRunning(ctx, e) {
  const host = keepHost(ctx);
  // A removed entry's task is ended first, so its launcher starts the program no more, then unregistered.
  if (e.remove) {
    await host.stop(e.remove);
    const r = await host.unregister(e.remove);
    return r.ok ? { status: 'satisfied' } : { status: 'failed', reason: r.reason };
  }
  const program = await host.resolve(e.start[0]);
  if (!program) return { status: 'failed', reason: e.start[0] + ' is not on PATH' };
  const launcher = host.launcher(ctx.home);
  if (!launcher.current) host.installLauncher(ctx.home);
  const want = desiredTask(e, program, launcher.path);
  const tasks = await host.tasks(e.replaces);
  const have = tasks.find((t) => t.name === e.name);
  // changeOnlyWhatChanged: a registration that already matches is not written again.
  if (taskDifferences(have, want).length) {
    const reg = await host.register(e.name, taskXml(want, host.user).bytes);
    if (!reg.ok) return { status: 'failed', reason: reg.reason };
  }
  let answers = e.health ? await host.health(e.health) : null;
  if (e.health ? !answers.ok : have?.state !== 'Running') {
    const started = await host.start(e.name);
    if (!started.ok) return { status: 'failed', reason: started.reason };
    for (let waited = 0; e.health && !answers.ok && waited < (ctx.keepRunningWaitMs ?? 30_000); waited += ctx.keepRunningPollMs ?? 2_000) {
      await new Promise((res) => setTimeout(res, ctx.keepRunningPollMs ?? 2_000));
      answers = await host.health(e.health);
    }
  }
  if (e.health && !answers.ok) return { status: 'failed', reason: e.name + ' is registered and started, but ' + e.health.join(' ') + ' does not answer' + (answers.reason ? ': ' + answers.reason : '') };
  // A hand-made task this entry replaces goes only once the agenv- task is there and answering.
  for (const n of e.replaces) {
    if (!tasks.some((t) => t.name === n)) continue;
    const gone = await host.unregister(n);
    if (!gone.ok) return { status: 'failed', reason: gone.reason };
  }
  return { status: 'satisfied' };
}

// The check verify runs: one row per entry and per task whose entry left, ok or why not.
export async function checkKeepRunning({ profile, ctx }) {
  const listed = keepEntries(profile, ctx);
  const r = await readKeepRunning(ctx, profile);
  const rows = listed.map((e) => {
    if (e.error) return { id: e.id, ok: false, why: e.error };
    if (!e.ownedBy && ctx.platform !== 'win32') return { id: e.id, ok: false, unsupported: true, why: unsupportedKeep(e, ctx) };
    return { id: e.id, ...keepState(e, r) };
  });
  for (const t of orphans(r.tasks, listed.filter((e) => !e.error))) rows.push({ id: t.name, ...keepState({ remove: t.name }, r) });
  return rows;
}
const unsupportedKeep = (e, ctx) => 'keepRunning registers ' + e.id + ' as a logon task on Windows only; on ' + ctx.platform + ' keep it running with your own ' + (ctx.platform === 'darwin' ? 'launchd agent' : 'systemd user unit') + ', or name that owner in ownedBy so agenv only checks it';

export const LISTS = [
  {
    key: 'env',
    note: (ctx) => (ctx.platform === 'win32' ? null : 'not restored on ' + ctx.platform + ': a POSIX shell reads variables from its own startup files, and agenv writes only PATH there'),
    items: (p, ctx) => (ctx.platform !== 'win32' ? [] : Object.keys(p.env ?? {}).filter((n) => !/_POSIX$/.test(n)).map((n) => item('env', n, { value: expandTokens(p.env[n], { home: ctx.home, cliProxyApiHome: ctx.cliProxyApiHome, windows: true }) }))),
    read: async (ctx, p) => ({ ok: true, values: await userEnvGet(ctx, Object.keys(p.env ?? {}).filter((n) => !/_POSIX$/.test(n))) }),
    present: (e, r) => r.values[e.item] === e.value,
    operation: 'configure', resource: (id) => 'config:env/' + id, permissions: ['write-home'],
    async apply(ctx, e) { await userEnvSet(ctx, e.item, e.value); return { status: 'satisfied' }; },
  },
  {
    key: 'pathEntries',
    items: (p, ctx) => (p.pathEntries ?? []).map((e) => { const dir = expandTokens(e, { home: ctx.home, cliProxyApiHome: ctx.cliProxyApiHome, windows: ctx.platform === 'win32' }); return item('pathEntries', dir); }),
    read: async (ctx, p) => {
      const dirs = (p.pathEntries ?? []).map((e) => expandTokens(e, { home: ctx.home, cliProxyApiHome: ctx.cliProxyApiHome, windows: ctx.platform === 'win32' }));
      const on = {};
      for (const d of dirs) on[d] = await onUserPath(ctx, d);
      return { ok: true, values: on };
    },
    present: (e, r) => r.values[e.item] === true,
    operation: 'configure', resource: (id) => 'path:user/' + id, permissions: ['path'],
    async apply(ctx, e) { await runSteps([{ pathAdd: e.item }], ctx); return { status: 'satisfied' }; },
  },
  {
    key: 'git',
    owner: 'git',
    // git.config pairs, and on Windows the gpg Git for Windows ships with its folder on PATH, since
    // commit.gpgsign fails every commit while gpg cannot be started (bootstrap.ps1 step 4).
    items: (p, ctx) => {
      const out = Object.entries(p.git?.config ?? {}).map(([k, v]) => item('git', k + '=' + v, { name: k, value: String(v) }));
      const gpg = ctx.platform === 'win32' ? p.git?.gpgProgram?.windows : null;
      // The gpg is either here already or arrives with Git for Windows from the winget list of the
      // same load (agenv's own git is MinGit, which ships none); then both entries wait for it.
      const gitForWindows = (p.packageLists?.wingetPackages ?? []).find((x) => /^(winget:)?Git\.Git$/i.test(x));
      if (gpg && (existsSync(gpg) || gitForWindows)) {
        const after = gitForWindows && !existsSync(gpg) ? { after: ['packageLists.wingetPackages:' + gitForWindows] } : {};
        out.push(item('git', 'gpg.program=' + gpg, { name: 'gpg.program', value: gpg, ...after }));
        out.push(item('git', 'PATH ' + path.win32.dirname(gpg.replaceAll('/', '\\')), { dir: path.win32.dirname(gpg.replaceAll('/', '\\')), ...after }));
      }
      return out;
    },
    read: async (ctx, p) => {
      const r = await exec(ctx, ['git', 'config', '--global', '--list'], { fresh: true });
      if (r.missing) return { ok: false, missing: true, reason: 'git is not on PATH' };
      // git config --list exits 1 when the global file does not exist yet, which is an empty list.
      const values = {};
      if (r.status === 'satisfied') for (const l of lines(r.text)) { const at = l.indexOf('='); if (at > 0) values[norm(l.slice(0, at))] = l.slice(at + 1); }
      const gpg = ctx.platform === 'win32' ? p.git?.gpgProgram?.windows : null;
      const dirOn = gpg ? await onUserPath(ctx, path.win32.dirname(gpg.replaceAll('/', '\\'))) : false;
      return { ok: true, values, dirOn };
    },
    present: (e, r) => (e.dir ? r.dirOn : r.values[norm(e.name)] === e.value),
    operation: 'configure', resource: (id) => (id.startsWith('PATH ') ? 'path:user/' + id.slice(5) : 'config:git/' + id.split('=')[0]), permissions: ['write-home'],
    async apply(ctx, e) {
      if (e.dir) { await runSteps([{ pathAdd: e.dir }], ctx); return { status: 'satisfied' }; }
      return exec(ctx, ['git', 'config', '--global', e.name, e.value], { fresh: true });
    },
  },
  {
    key: 'npmGlobals',
    owner: 'node',
    // Only the declared packages are tracked; one installed by hand joins the manifest on purpose,
    // and a package a selected tool installs is pinned there instead.
    items: (p, ctx) => (p.npmGlobals ?? []).filter((s) => !ctx.ownedPackages?.has(npmName(s))).map((s) => item('npmGlobals', s, { name: npmName(s), version: npmVersion(s) })),
    skipped: (p, ctx) => (p.npmGlobals ?? []).filter((s) => ctx.ownedPackages?.has(npmName(s))).map((s) => s + ' is pinned by the ' + ctx.ownedPackages.get(npmName(s)) + ' tool'),
    read: fromCommand(['npm', 'ls', '-g', '--depth=0', '--json'], (t) => Object.entries(JSON.parse(t).dependencies ?? {}).map(([n, d]) => n + '@' + d.version)),
    present: (e, r) => r.have.includes(e.item),
    operation: 'install', resource: (id) => 'package:npm/' + npmName(id), permissions: ['network', 'write-home'],
    // Two declared packages can ship one command name (basedpyright and pyright both install a
    // pyright shim), and npm refuses the second either way round, so the source machine holds both
    // only through a forced install. The second is forced only when the shim npm names belongs to
    // another package this profile declares; any other existing file still stops the install.
    async apply(ctx, e) {
      const r = await exec(ctx, ['npm', 'install', '-g', e.item], { fresh: true, timeoutMs: 900_000 });
      const file = r.status === 'satisfied' ? null : (r.err + r.text).match(/File exists: (.+?)\r?\n/)?.[1]?.trim();
      if (!file || !existsSync(file)) return r;
      const declared = (e.profile.npmGlobals ?? []).map(npmName).filter((n) => n !== e.name);
      const shim = readFileSync(file, 'utf8');
      const owner = declared.find((n) => new RegExp('node_modules[\\\\/]' + n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '[\\\\/]').test(shim));
      if (!owner) return r;
      const forced = await exec(ctx, ['npm', 'install', '-g', '--force', e.item], { fresh: true, timeoutMs: 900_000 });
      return forced.status === 'satisfied' ? forced : { ...forced, reason: forced.reason + ' (forced past the ' + path.basename(file) + ' shim ' + owner + ' installed)' };
    },
    // A package a pinned tool installs keeps its version in that pin alone, so save drops it here.
    save: (ctx, { declared, have }) => declared.filter((s) => !ctx.ownedPackages?.has(npmName(s))).map((s) => have.find((h) => npmName(h) === npmName(s))).filter(Boolean),
  },
  {
    key: 'claudePlugins.marketplaces',
    owner: 'claude-code',
    items: (p) => Object.entries(p.claudePlugins?.marketplaces ?? {}).map(([n, spec]) => item('claudePlugins.marketplaces', n, { spec: String(spec).replace(/^(github|git):/, '') })),
    read: fromCommand(['claude', 'plugin', 'marketplace', 'list', '--json'], (t) => JSON.parse(t).map((m) => m.name)),
    present: (e, r) => r.have.includes(e.item),
    ...manager('claude-marketplace', (e) => ['claude', 'plugin', 'marketplace', 'add', e.spec], { owner: 'claude-code', resource: (id) => 'config:claude-marketplace/' + id }),
  },
  {
    key: 'claudePlugins.enabled',
    owner: 'claude-code',
    // A @builtin plugin ships inside Claude Code, which claude plugin list does not print; its on
    // or off state returns with settings.json.
    items: (p) => (p.claudePlugins?.enabled ?? []).filter((id) => !id.endsWith('@builtin')).map((id) => item('claudePlugins.enabled', id, { after: ['claudePlugins.marketplaces:' + id.split('@')[1]] })),
    skipped: (p) => (p.claudePlugins?.enabled ?? []).filter((id) => id.endsWith('@builtin')).map((id) => id + ' ships with Claude Code'),
    // A plugin from a marketplace settings.json names on a private GitHub repository installs only
    // once this machine can clone it, which needs the person's GitHub sign-in (measured 2026-11-06
    // on the clean guest: openflirt@openflirt failed as not found in its marketplace, whose repository
    // LilMGenius/openflirt answers 404 without one).
    async refine(ctx, p, entries) {
      const settings = ctx.dataRoot ? path.join(ctx.dataRoot, 'configs', 'claude', 'settings.json') : null;
      if (!settings || !existsSync(settings)) return entries;
      const known = readJson(settings).extraKnownMarketplaces ?? {};
      const privateRepo = new Map();
      for (const [name, m] of Object.entries(known)) {
        if (p.claudePlugins?.marketplaces?.[name] || m?.source?.source !== 'github' || !m.source.repo) continue;
        const r = await (ctx.fetch ?? fetch)('https://github.com/' + m.source.repo, { method: 'HEAD', redirect: 'manual' }).catch(() => null);
        if (r?.status === 404) privateRepo.set(name, m.source.repo);
      }
      return entries.map((e) => { const repo = privateRepo.get(e.item.split('@')[1]); return repo ? { ...e, person: 'sign in to GitHub on this machine (gh auth login, then gh auth setup-git) so Claude Code can clone the private marketplace ' + repo + ', then load again to install ' + e.item } : e; });
    },
    read: fromCommand(['claude', 'plugin', 'list', '--json'], (t) => JSON.parse(t).map((x) => x.id)),
    present: (e, r) => r.have.includes(e.item),
    ...manager('claude-plugin', (e) => ['claude', 'plugin', 'install', e.item], { owner: 'claude-code', resource: (id) => 'config:claude-plugin/' + id }),
    // The plugins settings.json turns on, as snapshot.ps1 read them.
    saveReads: false,
    save: (ctx, { file }) => { const s = file('configs/claude/settings.json'); return s === null ? null : Object.entries(JSON.parse(s).enabledPlugins ?? {}).filter(([, on]) => on).map(([id]) => id); },
  },
  {
    key: 'codexPlugins.enabled',
    // They return with config.toml, which load writes as a file.
    items: () => [],
    save: (ctx, { file }) => { const s = file('configs/codex/config.toml'); return s === null ? null : [...s.matchAll(/^\[plugins\."([^"]+)"\]/gm)].map((m) => m[1]); },
  },
  {
    key: 'codexPlugins.remote',
    owner: 'codex',
    // Kept per ChatGPT account on OpenAI's side, so the signed-in account gains whichever it lacks.
    // The catalog answers only a Codex signed in with ChatGPT, and a sign-in is a person's step that
    // agenv never copies between machines, so before it each plugin waits for that person.
    items: (p, ctx) => {
      const signedIn = existsSync(path.join((ctx.env ?? process.env).CODEX_HOME ?? path.join(ctx.home, '.codex'), 'auth.json'));
      return (p.codexPlugins?.remote ?? []).map((id) => item('codexPlugins.remote', id, signedIn ? {} : { person: 'sign in to Codex with ChatGPT (codex login), then load again to add ' + id }));
    },
    read: fromCommand(['codex', 'plugin', 'list'], (t) => [...t.matchAll(/^(\S+@\S+)\s+installed/gm)].map((m) => m[1])),
    present: (e, r) => r.have.includes(e.item),
    ...manager('codex-plugin', (e) => ['codex', 'plugin', 'add', e.item], { owner: 'codex', resource: (id) => 'config:codex-plugin/' + id }),
    save: (ctx, { have }) => have.filter((id) => id.endsWith('@openai-curated-remote')),
  },
  {
    key: 'skillPackages',
    owner: 'node',
    // A source the skills lock records is kept; moving it to a newer version is skillInstall.update.
    items: (p) => (p.skillPackages ?? []).map((s) => item('skillPackages', s.source)),
    read: async (ctx) => {
      const lock = path.join(ctx.home, '.agents', '.skill-lock.json');
      if (!existsSync(lock)) return { ok: true, have: [] };
      return { ok: true, have: Object.values(readJson(lock).skills ?? {}).map((s) => sourceKey(s.sourceUrl ?? '')) };
    },
    present: (e, r) => r.have.includes(sourceKey(e.item)),
    ...manager('skills', (e) => skillArgv(e.profile, e.item), { owner: 'node', resource: (id) => 'config:skills/' + sourceKey(id) }),
  },
  {
    key: 'skillLinks',
    // Each checkout's skills junctioned into the agent skill roots by the same script the hidden
    // agenv-skill-links task runs; its audit says how many links are missing.
    items: (p, ctx) => (p.skillLinks?.sources ?? []).map((s) => { const dir = expandTokens(s, { home: ctx.home, cliProxyApiHome: ctx.cliProxyApiHome, windows: ctx.platform === 'win32' }); return item('skillLinks', dir, existsSync(dir) ? {} : { block: { status: 'unsupported', code: 'checkout-missing', reason: dir + ' is not here; clone that checkout and load again' } }); }),
    read: async (ctx, p) => {
      const values = {};
      for (const e of LISTS.find((l) => l.key === 'skillLinks').items(p, ctx).filter((x) => !x.block)) {
        const r = await linkSkills(ctx, e.item, false);
        if (r.missing) return { ok: false, missing: true, reason: 'node is not on PATH' };
        values[e.item] = r.status === 'satisfied' ? Number(r.text.match(/(\d+) repairs/)?.[1] ?? NaN) : r.reason;
      }
      return { ok: true, values };
    },
    present: (e, r) => r.values[e.item] === 0,
    problem: (e, r) => (typeof r.values[e.item] === 'string' ? r.values[e.item] : null),
    operation: 'configure', resource: (id) => 'config:skill-links/' + id, permissions: ['write-home'],
    apply: (ctx, e) => linkSkills(ctx, e.item, true),
  },
  {
    key: 'ghExtensions',
    owner: 'gh',
    items: (p) => (p.ghExtensions ?? []).map((x) => item('ghExtensions', x)),
    read: fromCommand(['gh', 'extension', 'list'], (t) => lines(t).map((l) => l.split('\t')[1]).filter(Boolean)),
    present: (e, r) => r.have.map(norm).includes(norm(e.item)),
    ...manager('gh-extension', (e) => ['gh', 'extension', 'install', e.item], { owner: 'gh', resource: (id) => 'config:gh-extension/' + id }),
    save: (ctx, { have }) => have,
  },
  ...Object.entries(PACKAGE_LISTS).map(([sub, m]) => ({
    key: 'packageLists.' + sub,
    items: (p) => (p.packageLists?.[sub] ?? []).map((x) => item('packageLists.' + sub, x, m.install ? {} : { block: { status: 'unsupported', code: 'no-installer', reason: 'a conda environment is created from its exported file, which agenv save does not write yet; run snapshot.ps1 and conda env create --file configs/conda/envs/' + x + '.yml' } })),
    read: m.read,
    present: (e, r) => { const name = m.name ?? ((x) => x); return r.have.map((x) => norm(name(x))).includes(norm(name(e.item))); },
    ...(m.confirm ? { confirm: (ctx, e) => m.confirm(ctx, e.item) } : {}),
    ...manager(m.exe, (e) => m.install(e.item), { owner: m.exe === 'winget' ? null : m.exe, resource: (id) => 'package:' + m.exe + '/' + id, env: m.env, okExits: m.okExits ?? [], gapExits: m.gapExits ?? {}, ...(m.timeoutMs ? { timeoutMs: m.timeoutMs } : {}) }),
    save: (ctx, { have }) => have,
  })),
  {
    key: 'vscodeExtensions',
    owner: 'vscode',
    items: (p) => (p.vscodeExtensions ?? []).map((x) => item('vscodeExtensions', x)),
    read: fromCommand(['code', '--list-extensions'], (t) => lines(t).map(norm)),
    present: (e, r) => r.have.includes(norm(e.item)),
    ...manager('vscode-extension', (e) => ['code', '--install-extension', e.item], { owner: 'vscode', resource: (id) => 'config:vscode-extension/' + norm(id) }),
    save: (ctx, { have }) => have,
  },
  {
    key: 'chatgptConnectors.list',
    // A connection is an OAuth grant to the account, so each missing one is a step for a person.
    items: (p) => (p.chatgptConnectors?.list ?? []).map((x) => item('chatgptConnectors.list', x, { person: 'connect ' + x + ' in ChatGPT (Settings, Apps) with the account Codex signs in with' })),
    read: async (ctx) => readConnectors(ctx),
    present: (e, r) => r.have.includes(e.item),
    operation: 'auth', resource: (id) => 'config:chatgpt-connector/' + id, permissions: [],
    save: (ctx, { have }) => have,
  },
  {
    key: 'chromeExtensions.list',
    // Chrome installs an extension only from the Web Store with a person's click.
    items: (p) => (p.chromeExtensions?.list ?? []).map((x) => item('chromeExtensions.list', x, { person: 'install ' + x.slice(x.indexOf(' ') + 1) + ' from https://chromewebstore.google.com/detail/' + x.split(' ')[0] + ' in the Chrome profile ' + p.chromeExtensions.profile })),
    read: async (ctx, p) => readChrome(ctx, p.chromeExtensions?.profile),
    present: (e, r) => r.have.includes(e.item),
    operation: 'configure', resource: (id) => 'config:chrome-extension/' + id.split(' ')[0], permissions: [],
    save: (ctx, { have }) => have,
  },
  {
    key: 'keepRunning',
    // One entry per program; on Windows an entry with a start command is the hidden agenv-<id> logon
    // task, an entry ownedBy another owner is only checked, and elsewhere a start entry is unsupported.
    items: (p, ctx) => keepEntries(p, ctx).map((e) => item('keepRunning', e.id, e.error ? { block: { status: 'failed', code: 'entry-invalid', reason: e.error } } : !e.ownedBy && ctx.platform !== 'win32' ? { ...e, block: { status: 'unsupported', code: 'platform', reason: unsupportedKeep(e, ctx) } } : e)),
    // A task this list registered whose entry left the profile is one more entry: its removal.
    refine: async (ctx, p, listed) => {
      if (ctx.platform !== 'win32') return listed;
      const tasks = await keepHost(ctx).tasks([]);
      return [...listed, ...orphans(tasks, listed.filter((e) => !e.block)).map((t) => item('keepRunning', REMOVE + t.name, { remove: t.name }))];
    },
    entryFor: (ctx, p, id) => (id.startsWith(REMOVE) ? item('keepRunning', id, { remove: id.slice(REMOVE.length) }) : null),
    read: (ctx, p) => readKeepRunning(ctx, p),
    saveRead: (ctx, p) => readKeepRunning(ctx, p, { health: false }),
    present: (e, r) => keepState(e, r).ok,
    problem: (e, r) => { const s = keepState(e, r); return s.owned || s.missing ? s.why : null; },
    operation: 'configure', resource: (id) => 'config:keep-running/' + id, permissions: ['write-home'],
    apply: applyKeepRunning,
    save: (ctx, { declared, have }) => captureKeepRunning({ declared, tasks: have, home: ctx.home }),
  },
];

function skillArgv(profile, source) {
  const si = profile.skillInstall ?? {};
  const cli = (si.cli ?? 'npx -y skills@latest').split(/\s+/).filter(Boolean);
  const args = si.args ?? ['add', '<source>', '--global', '--agent', '*', '-y'];
  return [...cli, ...args.map((a) => a.replaceAll('<source>', source))];
}

function linkSkills(ctx, source, apply) {
  const script = path.join(ctx.applicationRoot, 'scripts', 'link-skills.mjs');
  const targets = [path.join(ctx.home, '.agents', 'skills'), path.join(ctx.home, '.claude', 'skills')];
  return exec(ctx, ['node', script, '--source', source, ...targets.flatMap((t) => ['--target', t]), '--link-mode', 'junction', '--prune', ...(apply ? ['--apply'] : [])], { fresh: true, timeoutMs: 300_000 });
}

// --- load ------------------------------------------------------------------------------------

const actionId = (list, id) => 'list:' + list + ':' + id;

// The winget packages that install a list's owner program. A list waits for such an entry of the
// same load, since the program reaches a new terminal's PATH only once that installer ran (measured
// 2026-11-06 on the clean guest: VS Code's bin folder joined the user PATH with the winget entry,
// after 26 extension installs had already found no code).
// A package list's owner is its manager's command (rustup, uv, ...); an id ending in * matches any
// version suffix (the .NET SDK is one winget package per major version).
const WINGET_OWNERS = { vscode: ['Microsoft.VisualStudioCode'], gh: ['GitHub.cli'], git: ['Git.Git'], 'claude-code': ['Anthropic.ClaudeCode'], node: ['OpenJS.NodeJS', 'OpenJS.NodeJS.LTS'], rustup: ['Rustlang.Rustup'], uv: ['astral-sh.uv'], bun: ['Oven-sh.Bun'], dotnet: ['Microsoft.DotNet.SDK.*'], pnpm: ['pnpm.pnpm'], choco: ['Chocolatey.Chocolatey'], conda: ['Anaconda.Miniconda3', 'Anaconda.Anaconda3'] };
const ownsId = (owner, id) => (WINGET_OWNERS[owner] ?? []).some((o) => (o.endsWith('*') ? norm(id).startsWith(norm(o.slice(0, -1))) : norm(id) === norm(o)));
const ownerEntries = (profile, owner) => (profile.packageLists?.wingetPackages ?? []).filter((x) => ownsId(owner, x.replace(/^winget:/, ''))).map((x) => 'packageLists.wingetPackages:' + x);

// The load actions for every list the profile declares, and one report row per list. installing
// names the tools this same load installs or updates: a list whose program is missing now but
// arrives with one of them is planned whole and runs after it; otherwise the list is one blocked
// action naming what is missing.
export async function planLists({ profile, ctx, installing = new Set() }) {
  const desired = [];
  const report = [];
  const taken = new Set();
  const reads = new Map();
  for (const spec of LISTS) {
    if (get(profile, spec.key) === undefined || !spec.read) continue;
    const listed = spec.items(profile, ctx).map((e) => ({ ...e, profile }));
    const entries = spec.refine ? await spec.refine(ctx, profile, listed) : listed;
    const row = { key: spec.key, declared: entries.length, present: 0, missing: 0 };
    const note = spec.note?.(ctx);
    if (note) row.note = note;
    const skipped = spec.skipped?.(profile, ctx) ?? [];
    if (skipped.length) row.skipped = skipped;
    if (!entries.length) { report.push(row); continue; }
    if (!reads.has(spec.key)) reads.set(spec.key, await spec.read(ctx, profile).catch((e) => ({ ok: false, reason: e.message })));
    const r = reads.get(spec.key);
    if (!r.ok && !(r.missing && spec.owner && (installing.has(spec.owner) || ownerEntries(profile, spec.owner).length))) {
      row.missing = entries.length;
      row.note = 'not read: ' + r.reason;
      desired.push({ id: 'list:' + spec.key, adapterId: 'lists', operation: 'configure', inputs: { list: spec.key }, writes: ['config:list/' + spec.key], permissions: [], block: { status: 'unsupported', code: r.missing ? 'missing-manager' : 'list-unreadable', reason: spec.key + ' (' + entries.length + ' listed) cannot be read: ' + r.reason } });
      report.push(row);
      continue;
    }
    for (const e of entries) {
      if (r.ok && !e.block && (spec.present(e, r) || (await spec.confirm?.(ctx, e)))) { row.present++; continue; }
      row.missing++;
      const key = spec.resource(e.item);
      if (taken.has(key)) continue;
      taken.add(key);
      const problem = r.ok ? spec.problem?.(e, r) : null;
      const block = e.block ?? (problem ? { status: 'failed', code: 'list-unreadable', reason: problem } : e.person ? { status: 'needs-consent', code: 'person-step', reason: e.person } : null);
      desired.push({ id: actionId(spec.key, e.item), adapterId: 'lists', operation: spec.operation, ...(spec.owner ? { owner: spec.owner } : {}), inputs: { list: spec.key, item: e.item, ...(e.version ? { version: e.version } : {}) }, writes: [key], afterLists: [...(e.after ?? []), ...(spec.owner ? ownerEntries(profile, spec.owner) : [])], permissions: spec.permissions ?? ['network', 'write-home'], ...(block ? { block } : {}) });
    }
    report.push(row);
  }
  // An entry waits for the entry of another list it needs (a plugin for its marketplace) only when
  // that one is in the plan too.
  const ids = new Set(desired.map((d) => d.id));
  for (const d of desired) { d.after = (d.afterLists ?? []).map((a) => 'list:' + a).filter((a) => ids.has(a)); delete d.afterLists; }
  return { desired, report };
}

// The executor's adapter for list actions: each runs its owner program, then the list is read
// again and the action changed only when the entry is there now.
export function listAdapter({ profile, ctx }) {
  return {
    idempotent: {},
    async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); },
    // The executor's deadline covers the install and the read after it: the install's own timeout
    // plus the longest list read (winget export's 5 minutes) and a minute's margin.
    deadlineMs(action) {
      const spec = LISTS.find((l) => l.key === action.inputs.list);
      return spec?.timeoutMs ? spec.timeoutMs + 6 * 60_000 : undefined;
    },
    async apply(action) {
      const spec = LISTS.find((l) => l.key === action.inputs.list);
      // The plan writes a path under the home as {HOME}, so the entry is matched in either form.
      const local = expandTokens(action.inputs.item, { home: ctx.home, cliProxyApiHome: ctx.cliProxyApiHome, windows: ctx.platform === 'win32' });
      const entry = spec?.items(profile, ctx).find((e) => e.item === action.inputs.item || e.item === local) ?? spec?.entryFor?.(ctx, profile, action.inputs.item);
      if (!spec?.apply || !entry) return { status: 'failed', summary: 'no list entry ' + action.inputs.list + ' ' + action.inputs.item + ' in this profile' };
      const out = await spec.apply(ctx, { ...entry, profile });
      if (out.gap) return { status: 'unsupported', summary: out.gap };
      if (out.status !== 'satisfied') return { status: 'failed', summary: action.inputs.list + ' ' + entry.item + ': ' + out.reason };
      const after = await spec.read(ctx, profile);
      // An installer that returns before it registers the package (Claude's setup exits while its
      // updater finishes, measured 2026-11-06 on the clean guest) shows up a little later, so a
      // confirm is asked again for up to two minutes.
      let there = after.ok && spec.present(entry, after);
      for (let i = 0; !there && spec.confirm && i < 9; i++) {
        if (i) await new Promise((r) => setTimeout(r, ctx.settleMs ?? 15_000));
        there = await spec.confirm(ctx, entry);
      }
      if (!there) return { status: 'failed', summary: action.inputs.list + ' ' + entry.item + ' ran, but reading the list again does not show it' + (after.ok ? '' : ': ' + after.reason) };
      return { status: 'changed', summary: 'added ' + entry.item + ' to ' + action.inputs.list, changedResources: action.resourceKeys };
    },
  };
}

// --- save ------------------------------------------------------------------------------------

// What each list the manifest keeps holds on this machine now, for the save preview: values maps a
// dotted manifest path to its new list, skipped names each list left as it was and why. file(repo)
// is the text a save writes at that profile path (or the data root's current copy).
export async function readLists({ profile, ctx, file }) {
  const values = {};
  const skipped = [];
  const declaredAt = (key) => get(profile, key);
  for (const spec of LISTS) {
    if (!spec.save || !Array.isArray(declaredAt(spec.key))) continue;
    let r = { ok: true, have: [] };
    if (spec.read && spec.saveReads !== false) r = await (spec.saveRead ?? spec.read)(ctx, profile).catch((e) => ({ ok: false, reason: e.message }));
    if (!r.ok) { skipped.push({ key: spec.key, reason: r.reason }); continue; }
    try {
      const next = spec.save(ctx, { declared: declaredAt(spec.key), have: r.have ?? [], file });
      if (next === null) skipped.push({ key: spec.key, reason: 'its source file is not in this save' });
      else values[spec.key] = next;
    } catch (e) { skipped.push({ key: spec.key, reason: e.message }); }
  }
  // MCP servers: one list per agent, derived from the config file each one names under sources.
  for (const [agent, repo] of Object.entries(profile.mcpServers?.sources ?? {})) {
    if (!Array.isArray(profile.mcpServers[agent])) continue;
    const text = file(repo);
    if (text === null) { skipped.push({ key: 'mcpServers.' + agent, reason: repo + ' is neither in the data root nor captured by this save' }); continue; }
    try { values['mcpServers.' + agent] = mcpServerLines(text, repo); } catch (e) { skipped.push({ key: 'mcpServers.' + agent, reason: repo + ': ' + e.message }); }
  }
  if (Array.isArray(values['packageLists.wingetPackages'])) values['packageLists.wingetPackages'] = [...values['packageLists.wingetPackages'], ...(await managerEntries(ctx, profile, values['packageLists.wingetPackages']))];
  return { values, skipped };
}

// A manager whose package list the profile keeps, installed here some other way than winget (uv's
// own installer, bun's install script, the .NET SDK with Visual Studio; measured 2026-11-06 on the
// source machine), is saved as its winget package, so a new PC installs it before its list.
async function managerEntries(ctx, profile, winget) {
  const out = [];
  for (const [sub, m] of Object.entries(PACKAGE_LISTS)) {
    if (m.exe === 'winget' || !m.install || !(profile.packageLists?.[sub] ?? []).length) continue;
    if (winget.some((x) => ownsId(m.exe, x.replace(/^winget:/, ''))) || !(await locate(ctx, m.exe, true))) continue;
    let id = WINGET_OWNERS[m.exe]?.[0];
    if (id?.endsWith('*')) {
      const r = await exec(ctx, [m.exe, '--version'], { fresh: true, timeoutMs: 60_000 });
      const major = r.status === 'satisfied' ? String(r.text).match(/^(\d+)\./m)?.[1] : null;
      id = major ? id.slice(0, -1) + major : null;
    }
    if (id) out.push(id);
  }
  return out;
}

