#!/usr/bin/env node
// Finds a plugin marketplace that points at a local git checkout which fell behind the release its source repository published.
// A Git marketplace is resynced by its host at every start; a local one is updated by nobody, so a checkout recloned from a stale
// fork kept serving an old plugin version while every other check passed. Read-only, and it needs the GitHub CLI signed in.
// The source repository is the checkout's upstream remote, otherwise its origin, otherwise that origin's fork parent; a fork with no
// upstream remote is named, since nothing pulls the parent's releases into it.
//   node scripts/local-marketplace-drift.mjs [--home <dir>]
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function run(command, args) {
  try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// { name, dir } for each local marketplace Codex (config.toml) or Claude Code (known_marketplaces.json) reads.
export function localMarketplaces(codexConfig, claudeMarketplaces) {
  const found = [];
  for (const match of (codexConfig || '').matchAll(/^\[marketplaces\.([^\]]+)\]\r?\n((?:(?!^\[).*\r?\n?)*)/gm)) {
    if (!/^source_type = "local"/m.test(match[2])) continue;
    const source = match[2].match(/^source = ['"](.+)['"]/m);
    if (source) found.push({ name: match[1], dir: source[1].replace(/^\\\\\?\\/, '').replace(/\\\\/g, '\\') });
  }
  for (const [name, entry] of Object.entries(claudeMarketplaces || {})) {
    const dir = entry.source?.path ?? (entry.source?.source === 'directory' ? entry.installLocation : null);
    if (dir) found.push({ name, dir });
  }
  return found;
}

// The highest plugin version a checkout's plugin manifests declare, searched three levels deep.
export function checkoutVersion(dir, depth = 0) {
  const versions = [];
  for (const host of ['.codex-plugin', '.claude-plugin']) {
    try { versions.push(JSON.parse(readFileSync(path.join(dir, host, 'plugin.json'), 'utf8')).version); } catch { /* no manifest for this host here */ }
  }
  if (depth < 3) {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { /* unreadable folder holds no manifest */ }
    for (const e of entries) if (e.isDirectory() && !['.git', 'node_modules'].includes(e.name)) versions.push(checkoutVersion(path.join(dir, e.name), depth + 1));
  }
  return versions.filter(Boolean).sort(compareVersions).at(-1) ?? null;
}

export function compareVersions(a, b) {
  const parts = (v) => String(v).replace(/^v/, '').split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

const repoOf = (url) => url?.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i)?.[1] ?? null;

// Findings for each local marketplace: skipped (not a checkout), no upstream (a fork nothing pulls from), behind, or current.
// remotesOf(dir) answers { upstream, origin } URLs, forkParent(repo) the parent of a fork or null, latestRelease(repo) a tag or null.
export function marketplaceDrift(marketplaces, { remotesOf, forkParent, latestRelease, versionOf = checkoutVersion }) {
  return marketplaces.map(({ name, dir }) => {
    const remotes = existsSync(dir) ? remotesOf(dir) : null;
    if (!remotes) return { name, dir, state: 'skipped', detail: 'not a git checkout; its host keeps it current' };
    const origin = repoOf(remotes.origin);
    const parent = remotes.upstream ? null : origin && forkParent(origin);
    if (parent) return { name, dir, state: 'no-upstream', detail: `origin ${origin} is a fork of ${parent} and the checkout has no upstream remote` };
    const source = repoOf(remotes.upstream) ?? origin;
    const version = versionOf(dir);
    const latest = source && latestRelease(source);
    if (!version || !latest) return { name, dir, state: 'unknown', detail: `checkout version ${version ?? 'not found'}, ${source ?? 'no GitHub source'} latest release ${latest ?? 'not found'}` };
    const behind = compareVersions(version, latest) < 0;
    return { name, dir, state: behind ? 'behind' : 'current', detail: `checkout ${version}, ${source} latest release ${latest}` };
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf('--home');
  const home = at > 0 ? process.argv[at + 1] : os.homedir();
  const read = (file, parse) => (existsSync(file) ? parse(readFileSync(file, 'utf8')) : null);
  const marketplaces = localMarketplaces(
    read(path.join(home, '.codex', 'config.toml'), (t) => t),
    read(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), JSON.parse));
  const findings = marketplaceDrift(marketplaces, {
    remotesOf: (dir) => (run('git', ['-C', dir, 'rev-parse', '--show-toplevel'])
      ? { upstream: run('git', ['-C', dir, 'remote', 'get-url', 'upstream']), origin: run('git', ['-C', dir, 'remote', 'get-url', 'origin']) }
      : null),
    forkParent: (repo) => run('gh', ['api', `repos/${repo}`, '--jq', 'if .fork then .parent.full_name else "" end']) || null,
    latestRelease: (repo) => run('gh', ['api', `repos/${repo}/releases/latest`, '--jq', '.tag_name']) || null,
  });
  for (const f of findings) console.log(`${f.name}: ${f.state} (${f.detail})${f.state === 'behind' ? '; pull the checkout to the release' : f.state === 'no-upstream' ? '; add the parent as the upstream remote and pull its release' : ''}`);
  const failed = findings.filter((f) => f.state === 'behind' || f.state === 'no-upstream');
  console.log(failed.length ? `${failed.length} local marketplace${failed.length === 1 ? '' : 's'} behind its source` : `${findings.length} local marketplaces, none behind its source`);
  process.exitCode = failed.length ? 1 : 0;
}
