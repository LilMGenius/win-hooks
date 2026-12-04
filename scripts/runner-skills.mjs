#!/usr/bin/env node
// Keeps each runner's skill folders linked to this machine's skill sources. A runner holds no sign-in, so it cannot clone a private
// skill repository: each source checkout's committed main is pushed to a bare copy on the runner, checked out there sparsely (its
// skills folder and plugin manifest) and linked with link-skills into the runner user's ~/.agents/skills and ~/.claude/skills, the same
// junctions the skill-links task keeps on this machine. Codex plugin skills a runner session names come from this machine's plugin
// cache, newest version, copied by plugin and version and linked beside them. A folder an earlier hand copy left under a source skill's
// name is moved aside whole, never deleted, since link-skills refuses to displace what it did not create.
//   node scripts/runner-skills.mjs --host <ssh alias>... --root <runner folder> [--source <checkout>/skills ... | --no-sources]
//                                  [--exclude <checkout>]... [--plugin <plugin>/<skill>]... [--data-root <profile>] [--dry-run]
// Without either source flag, read the profile's skillLinks.sources. --dry-run prints the plan and touches no runner.
// Exit 0 when every host links every expected skill, 1 when one does not, 2 on a usage error.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const USAGE = 'usage: node scripts/runner-skills.mjs --host <ssh alias>... --root <runner folder> [--source <checkout>/skills ... | --no-sources] [--exclude <checkout>]... [--plugin <plugin>/<skill>]... [--data-root <profile>] [--dry-run]';
let values;
try {
  ({ values } = parseArgs({ options: { host: { type: 'string', multiple: true }, root: { type: 'string' }, source: { type: 'string', multiple: true }, 'no-sources': { type: 'boolean' }, exclude: { type: 'string', multiple: true }, plugin: { type: 'string', multiple: true }, 'data-root': { type: 'string' }, 'dry-run': { type: 'boolean' } } }));
  if (values.source && values['no-sources']) throw new Error('--source and --no-sources are mutually exclusive');
} catch (e) { console.error(e.message + '\n' + USAGE); process.exit(2); }
const hosts = values.host ?? [], root = values.root?.replaceAll('\\', '/');
if (!hosts.length || !root || hosts.some((h) => !/^[\w][\w@.-]*$/.test(h)) || !/^[A-Za-z]:\/[\w./ -]+$/.test(root)) { console.error(USAGE); process.exit(2); }

const home = os.homedir().replaceAll('\\', '/');
function profileSources() {
  const dataRoot = values['data-root'] ?? process.env.AGENV_DATA_ROOT ?? path.join(os.homedir(), '.agenv');
  const manifest = JSON.parse(fs.readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8'));
  return (manifest.skillLinks?.sources ?? []).map((s) => s.replaceAll('{HOME}', home));
}
const git = (args, timeout = 1800000) => spawnSync('git', args, { encoding: 'utf8', windowsHide: true, timeout });
const excluded = new Set(values.exclude ?? []);
const sources = (values['no-sources'] ? [] : values.source ?? profileSources()).map((s) => path.resolve(s)).filter((s) => fs.existsSync(s) && !excluded.has(path.basename(path.dirname(s))));
// Each source's checkout, the commit its origin/main names, and the skill names that commit holds.
const plan = sources.map((dir) => {
  const repo = path.dirname(dir), name = path.basename(repo), sub = path.basename(dir);
  const sha = git(['-C', repo, 'rev-parse', '--verify', '--quiet', 'origin/main^{commit}']).stdout.trim();
  const skills = sha ? git(['-C', repo, 'ls-tree', '-r', '--name-only', sha, '--', sub]).stdout.split('\n').filter((f) => f.endsWith('/SKILL.md')).map((f) => f.split('/').at(-2)) : [];
  return { repo, name, sub, sha, skills };
});
const unready = plan.filter((p) => !p.sha);
if (unready.length) { console.error('no origin/main in ' + unready.map((p) => p.repo).join(', ') + '; fetch it first'); process.exit(2); }
const cache = path.join(os.homedir(), '.codex', 'plugins', 'cache');
const dirs = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
const plugins = (values.plugin ?? []).map((spec) => {
  const [plugin, skill] = spec.split('/');
  if (!plugin || !skill || !/^[\w.-]+$/.test(plugin + skill)) { console.error('--plugin takes <plugin>/<skill>, got ' + spec + '\n' + USAGE); process.exit(2); }
  for (const market of dirs(cache)) {
    if (!dirs(path.join(cache, market)).includes(plugin)) continue;
    const version = dirs(path.join(cache, market, plugin)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).filter((v) => fs.existsSync(path.join(cache, market, plugin, v, 'skills', skill, 'SKILL.md'))).at(-1);
    if (version) return { plugin, skill, version, from: path.join(cache, market, plugin, version, 'skills', skill) };
  }
  return { plugin, skill, missing: true };
});
const expected = [...new Set([...plan.flatMap((p) => p.skills), ...plugins.filter((p) => !p.missing).map((p) => p.skill)])].sort();
const say = (...a) => console.log(new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }) + ' ' + a.join(' '));
say('sources', plan.map((p) => p.name + '@' + p.sha.slice(0, 9) + ' ' + p.skills.length).join(', ') + ' | plugins', plugins.map((p) => p.plugin + ':' + p.skill + (p.missing ? ' (not in the plugin cache here)' : '@' + p.version)).join(', ') || 'none');
if (values['dry-run']) { say('dry run: would sync', expected.length, 'skills to', hosts.join(', ')); process.exit(plugins.some((p) => p.missing) ? 1 : 0); }

// The ssh and scp this machine's git uses, so the runner aliases in ~/.ssh/config resolve the same way for all three.
const tool = (name) => { const g = path.join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git', 'usr', 'bin', name + '.exe'); return fs.existsSync(g) ? g : name; };
const ssh = tool('ssh'), scp = tool('scp');
const clean = (s) => String(s ?? '').replace(/#< CLIXML[\s\S]*$/, '').trim();
const ps = (host, script, timeout = 900000) => spawnSync(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from("$ProgressPreference='SilentlyContinue'; " + script, 'utf16le').toString('base64')], { encoding: 'utf8', windowsHide: true, timeout });
const linker = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'link-skills.mjs');
const linkerHash = createHash('sha256').update(fs.readFileSync(linker)).digest('hex').toUpperCase();
let failed = 0;
for (const host of hosts) {
  say(host, 'prepare', clean(ps(host, "New-Item -ItemType Directory -Force '" + root + "/bin','" + root + "/skill-src' | Out-Null; " + plan.map((p) => "if (-not (Test-Path '" + root + '/' + p.name + ".git')) { git init --bare -q '" + root + '/' + p.name + ".git'; 'created " + p.name + "' }").join('; ')).stdout).replace(/\r?\n/g, ' | ') || 'ready');
  const linkerState = clean(ps(host, "if ((Test-Path '" + root + "/bin/link-skills.mjs') -and (Get-FileHash -Algorithm SHA256 '" + root + "/bin/link-skills.mjs').Hash -eq '" + linkerHash + "') { 'current' } else { 'stale' }").stdout);
  if (linkerState !== 'current' && spawnSync(scp, ['-q', '-o', 'BatchMode=yes', linker, host + ':' + root + '/bin/link-skills.mjs'], { encoding: 'utf8', windowsHide: true, timeout: 300000 }).status !== 0) { say(host, 'FAIL linker copy'); failed++; continue; }
  for (const p of plan) {
    const pushed = git(['-C', p.repo, 'push', '-q', '--force', '--receive-pack=git receive-pack', host + ':' + root + '/' + p.name + '.git', p.sha + ':refs/skills/main']);
    if (pushed.status !== 0) say(host, 'push', p.name, 'FAILED', clean(pushed.stderr).slice(-300));
  }
  if (plan.length) {
    say(host, 'checkout', clean(ps(host, plan.map((p) => {
      const wt = root + '/skill-src/' + p.name;
      return "if (-not (Test-Path '" + wt + "/.git')) { git --git-dir='" + root + '/' + p.name + ".git' worktree add -q --detach --no-checkout '" + wt + "' refs/skills/main 2>&1 | Out-Null; git -C '" + wt + "' sparse-checkout set --cone " + p.sub + " .claude-plugin 2>&1 | Out-Null }; git -C '" + wt + "' checkout -q --detach --force refs/skills/main 2>&1 | Out-Null; '" + p.name + " ' + (git -C '" + wt + "' rev-parse --short HEAD)";
    }).join('; ')).stdout).replace(/\r?\n/g, ' | '));
    const names = plan.flatMap((p) => p.skills).map((n) => "'" + n + "'").join(',');
    say(host, 'aside', clean(ps(host, "$names = @(" + names + "); $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'; foreach ($r in @('.agents','.claude')) { foreach ($n in $names) { $p = Join-Path $HOME ($r + '/skills/' + $n); $i = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue; if ($i -and -not $i.LinkType) { New-Item -ItemType Directory -Force '" + root + "/skill-src/_replaced' | Out-Null; $to = '" + root + "/skill-src/_replaced/' + $r + '-' + $n + '-' + $stamp; Move-Item -LiteralPath $p -Destination $to; 'moved ' + $p + ' to ' + $to } } }").stdout).replace(/\r?\n/g, ' | ') || 'nothing in the way');
    say(host, 'link', clean(ps(host, "node '" + root + "/bin/link-skills.mjs' " + plan.map((p) => "--source '" + root + '/skill-src/' + p.name + '/' + p.sub + "'").join(' ') + " --link-mode junction --prune --apply > '" + root + "/skill-src/link-skills.log' 2>&1; 'exit ' + $LASTEXITCODE; Get-Content '" + root + "/skill-src/link-skills.log' -Tail 3").stdout).replace(/\r?\n/g, ' | '));
  }
  for (const p of plugins.filter((x) => !x.missing)) {
    const dest = root + '/skill-src/_plugins/' + p.plugin + '-' + p.version;
    const have = clean(ps(host, "if (Test-Path '" + dest + '/' + p.skill + "/SKILL.md') { 'have' } else { New-Item -ItemType Directory -Force '" + dest + "' | Out-Null; 'need' }").stdout);
    if (have === 'need' && spawnSync(scp, ['-q', '-r', '-o', 'BatchMode=yes', p.from, host + ':' + dest + '/'], { encoding: 'utf8', windowsHide: true, timeout: 300000 }).status !== 0) { say(host, 'plugin', p.plugin + ':' + p.skill, 'COPY FAILED'); continue; }
    ps(host, "$t = '" + (dest + '/' + p.skill).replaceAll('/', '\\') + "'; foreach ($r in @('.agents','.claude')) { $l = Join-Path $HOME ($r + '/skills/" + p.skill + "'); $i = Get-Item -LiteralPath $l -Force -ErrorAction SilentlyContinue; if ($i -and $i.LinkType -and $i.Target -ne $t) { Remove-Item -LiteralPath $l -Force; $i = $null }; if (-not $i) { New-Item -ItemType Junction -Path $l -Target $t | Out-Null } }");
  }
  const listed = clean(ps(host, "foreach ($r in @('.agents','.claude')) { $r + ':' + (@(Get-ChildItem (Join-Path $HOME ($r + '/skills')) -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'SKILL.md') } | ForEach-Object { $_.Name }) -join ',') }").stdout);
  for (const line of listed.split(/\r?\n/)) {
    const [r, list = ''] = line.split(':');
    const there = new Set(list.split(',').filter(Boolean)), missing = expected.filter((n) => !there.has(n));
    say(host, missing.length ? 'FAIL' : 'PASS', '~/' + r + '/skills', there.size + ' skills' + (missing.length ? ', missing ' + missing.join(',') : ', every expected skill'));
    if (missing.length) failed++;
  }
}
process.exit(failed ? 1 : 0);

