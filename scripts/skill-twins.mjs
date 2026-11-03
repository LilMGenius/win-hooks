#!/usr/bin/env node
// A skill a host serves from a global root and also from an installed plugin is listed twice, and the
// host may load the stale copy (2026-10-28: a hand-installed dev-visualizer beside the codexclaw one).
// Matches by folder name only. A global entry that resolves to the plugin's own skill folder (junction
// or symlink) is one skill, not a twin. Only the newest version directory of each plugin counts.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function dirs(parent) {
  try { return readdirSync(parent, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') || e.name === '.system'); } catch { return []; }
}

const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function globalSkills(home) {
  const roots = [path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'skills'), path.join(home, '.claude', 'skills')];
  const out = [];
  for (const root of roots) {
    for (const e of dirs(root)) {
      if (e.name === '.system') continue;
      const dir = path.join(root, e.name);
      if (existsSync(dir)) out.push({ name: e.name, dir });
    }
  }
  return out;
}

function pluginSkills(home) {
  const out = [];
  for (const host of ['.codex', '.claude']) {
    const cache = path.join(home, host, 'plugins', 'cache');
    for (const market of dirs(cache)) {
      for (const plugin of dirs(path.join(cache, market.name))) {
        const base = path.join(cache, market.name, plugin.name);
        const versions = dirs(base).map((v) => v.name).sort(byVersion);
        if (!versions.length) continue;
        const skillsDir = path.join(base, versions.at(-1), 'skills');
        for (const s of dirs(skillsDir)) out.push({ name: s.name, dir: path.join(skillsDir, s.name) });
      }
    }
  }
  return out;
}

export function skillTwins(home = os.homedir()) {
  const plugin = pluginSkills(home);
  const out = [];
  for (const g of globalSkills(home)) {
    const real = realpathSync(g.dir);
    for (const p of plugin) {
      if (p.name !== g.name || realpathSync(p.dir) === real) continue;
      out.push({ name: g.name, global: g.dir, plugin: p.dir });
    }
  }
  return out;
}

function main() {
  const i = process.argv.indexOf('--home');
  const found = skillTwins(i > 0 ? process.argv[i + 1] : os.homedir());
  for (const f of found) console.log('skill-twins: ' + f.name + ' is listed twice, global ' + f.global + ' and plugin ' + f.plugin + '; delete the global copy, the plugin ships the current one');
  console.log('skill-twins: ' + found.length + ' twins');
  process.exit(found.length ? 1 : 0);
}

if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
