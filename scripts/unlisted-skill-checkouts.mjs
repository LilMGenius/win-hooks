#!/usr/bin/env node
// Finds checkouts that carry skills but reach no agent: a repository the person commits to, holding a plugin manifest or a SKILL.md,
// that is neither a skillLinks source, nor installed (a plugin of that name, or a plugin marketplace, skill package or skills CLI
// install whose source is one of its remotes, so a fork installed from its upstream counts), nor excluded with a reason.
// A hand-written source list misses the checkout nobody remembered, and every check that reads only the list stays green. Read-only.
// The folders searched are the parents of the listed source checkouts, so the check follows wherever the person keeps checkouts.
// One repository counts once, however many worktrees or scratch clones of it sit beside each other (same origin or git common dir).
//   node scripts/unlisted-skill-checkouts.mjs --manifest <profile manifest.json> [--home <dir>]
// The install records are read from the home: ~/.codex/config.toml, ~/.claude/plugins/{installed_plugins,known_marketplaces}.json
// and ~/.agents/.skill-lock.json.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const skipDirs = new Set(['.git', 'node_modules', '.omo', '.re0', 'dist', 'build']);

function git(dir, args) {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// True when the folder holds a plugin manifest or a SKILL.md within four levels (skills/<group>/<name>/SKILL.md is the deepest layout in use).
function carriesSkills(dir, depth = 0) {
  if (depth === 0 && (existsSync(path.join(dir, '.claude-plugin', 'plugin.json')) || existsSync(path.join(dir, '.codex-plugin', 'plugin.json')))) return true;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return false; }
  if (entries.some((e) => e.isFile() && e.name === 'SKILL.md')) return true;
  if (depth >= 4) return false;
  return entries.some((e) => e.isDirectory() && !skipDirs.has(e.name) && carriesSkills(path.join(dir, e.name), depth + 1));
}

function pluginName(dir) {
  for (const host of ['.claude-plugin', '.codex-plugin']) {
    try { return JSON.parse(readFileSync(path.join(dir, host, 'plugin.json'), 'utf8')).name; } catch { /* the next host's manifest may name it */ }
  }
  return null;
}

const normalizeRemote = (url) => url.trim().replace(/\.git$/, '').replace(/^git@([^:]+):/, 'https://$1/').replace(/\/$/, '').toLowerCase();

// What is installed: plugin names (the part before "@marketplace") and the repository addresses plugins and skills come from.
export function installRecords({ codexConfig, claudeInstalled, claudeMarketplaces, skillLock, skillPackages }) {
  const names = new Set();
  const sources = new Set();
  for (const match of (codexConfig || '').matchAll(/^\[plugins\."([^"@]+)@[^"]+"\]/gm)) names.add(match[1]);
  for (const match of (codexConfig || '').matchAll(/^source = "(https?:\/\/[^"]+)"/gm)) sources.add(normalizeRemote(match[1]));
  for (const id of Object.keys(claudeInstalled?.plugins || {})) names.add(id.split('@')[0]);
  for (const { source } of Object.values(claudeMarketplaces || {})) {
    if (source?.repo) sources.add(normalizeRemote('https://github.com/' + source.repo));
    if (source?.url) sources.add(normalizeRemote(source.url));
  }
  for (const skill of Object.values(skillLock?.skills || {})) if (skill.sourceUrl) sources.add(normalizeRemote(skill.sourceUrl));
  for (const pkg of skillPackages || []) if (pkg.source) sources.add(normalizeRemote(pkg.source));
  return { names, sources };
}

// Each repository found under the roots with skills and at least one commit by its own configured author, grouped by origin.
export function skillCheckouts(roots) {
  const repos = new Map();
  for (const root of roots) {
    let names;
    try { names = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of names) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(root, entry.name);
      if (!existsSync(path.join(dir, '.git')) || !carriesSkills(dir)) continue;
      const author = git(dir, ['config', 'user.email']);
      if (!author || !git(dir, ['log', '-1', '--format=%H', `--author=${author}`])) continue;
      const remotes = [...new Set(git(dir, ['remote', '-v']).split('\n').map((l) => l.split(/\s+/)[1]).filter(Boolean).map(normalizeRemote))];
      const origin = git(dir, ['remote', 'get-url', 'origin']);
      const common = path.resolve(dir, git(dir, ['rev-parse', '--git-common-dir']) || '.git');
      const key = origin ? normalizeRemote(origin) : common.toLowerCase();
      if (!repos.has(key)) repos.set(key, { key, dirs: [], remotes: new Set(), plugin: null });
      const repo = repos.get(key);
      repo.dirs.push(dir);
      remotes.forEach((r) => repo.remotes.add(r));
      repo.plugin ??= pluginName(dir);
    }
  }
  return [...repos.values()];
}

// The repositories that reach no agent, each with the folders it was found in.
export function unlistedCheckouts({ sources, exclude, installed, roots }) {
  const sourceCheckouts = sources.map((s) => path.resolve(s).toLowerCase());
  const isSource = (dir) => sourceCheckouts.some((s) => s === dir.toLowerCase() || s.startsWith(dir.toLowerCase() + path.sep));
  const reasons = Object.entries(exclude || {}).filter(([, reason]) => typeof reason === 'string' && reason.trim());
  const isExcluded = (repo) => reasons.some(([name]) => repo.key.endsWith('/' + name.toLowerCase()) || repo.dirs.some((d) => path.basename(d).toLowerCase() === name.toLowerCase()));
  const isInstalled = (repo) => (repo.plugin && installed.names.has(repo.plugin)) || [...repo.remotes].some((r) => installed.sources.has(r));
  return skillCheckouts(roots).filter((repo) => !repo.dirs.some(isSource) && !isInstalled(repo) && !isExcluded(repo));
}

function argument(name, fallback) {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : fallback;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = argument('--home', os.homedir());
  const manifest = JSON.parse(readFileSync(argument('--manifest'), 'utf8'));
  const sources = (manifest.skillLinks?.sources || []).map((s) => s.replaceAll('{HOME}', home));
  const roots = [...new Set(sources.map((s) => path.dirname(git(s, ['rev-parse', '--show-toplevel']) || path.dirname(s))))];
  // A record that is absent means nothing is installed through it; one that exists but does not parse stops the check.
  const read = (file, parse) => (existsSync(file) ? parse(readFileSync(file, 'utf8')) : null);
  const installed = installRecords({
    codexConfig: read(path.join(home, '.codex', 'config.toml'), (t) => t),
    claudeInstalled: read(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.parse),
    claudeMarketplaces: read(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.parse),
    skillLock: read(path.join(home, '.agents', '.skill-lock.json'), JSON.parse),
    skillPackages: manifest.skillPackages,
  });
  const found = unlistedCheckouts({ sources, exclude: manifest.skillLinks?.exclude, installed, roots });
  for (const repo of found) console.log(repo.dirs.join(', ') + ' carries skills that no agent loads; list its skills folder in skillLinks.sources, install it as a plugin, or name it in skillLinks.exclude with the reason');
  console.log(found.length ? found.length + ' unlisted skill checkout' + (found.length === 1 ? '' : 's') : 'every skill checkout under ' + roots.join(', ') + ' is listed, installed or excluded');
  process.exitCode = found.length ? 1 : 0;
}
