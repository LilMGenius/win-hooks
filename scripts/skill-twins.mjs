#!/usr/bin/env node
// A skill a host serves from a global root and also from an installed plugin is listed twice, and the
// host may load the stale copy (2026-10-28: a hand-installed dev-visualizer beside the codexclaw one).
// The same holds for the links a trusted project carries in its own .agents/skills and .claude/skills, which
// the host reads whenever a session opens that checkout (2026-11-20: openflirt's fifteen skills listed twice
// beside its installed plugin). Matches by folder name only. An entry that resolves to the plugin's own skill
// folder (junction or symlink) is one skill, not a twin. Only the newest version directory of each plugin
// counts, and a plugin that files its skills one level deep by area (skills/<area>/<skill>) is read by skill.
// Known gap: Codex scans .agents/skills in every folder from the working directory up to the repository root
// and /etc/codex/skills (developers.openai.com/codex/skills), and this reads only a trusted project's root, so a
// nested folder's links and the admin root are unchecked until one of them duplicates a plugin skill here.
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function dirs(parent) {
  try { return readdirSync(parent, { withFileTypes: true }).filter((e) => !e.name.startsWith('.') || e.name === '.system'); } catch { return []; }
}

const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });

function linkedSkills(roots, scope) {
  const out = [];
  for (const root of roots) {
    for (const e of dirs(root)) {
      if (e.name === '.system') continue;
      const dir = path.join(root, e.name);
      if (existsSync(dir)) out.push({ name: e.name, dir, scope });
    }
  }
  return out;
}

const globalSkills = (home) => linkedSkills([path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'skills'), path.join(home, '.claude', 'skills')], 'global');

// Checkouts the founder trusted in Codex's config, whose own link folders the host reads when one is opened.
// The TOML header escapes each backslash of the path, so the path is read back by undoing exactly that.
function projectSkills(home) {
  let config;
  try { config = readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'); } catch { return []; }
  const roots = [...config.matchAll(/^\[projects\."(.+)"\]\s*$/gm)].map((m) => m[1].replaceAll('\\\\', '\\'));
  return linkedSkills(roots.flatMap((p) => [path.join(p, '.agents', 'skills'), path.join(p, '.claude', 'skills')]), 'project');
}

function skillFolders(skillsDir) {
  const out = [];
  for (const e of dirs(skillsDir)) {
    const dir = path.join(skillsDir, e.name);
    if (existsSync(path.join(dir, 'SKILL.md'))) out.push({ name: e.name, dir });
    else for (const s of dirs(dir)) if (existsSync(path.join(dir, s.name, 'SKILL.md'))) out.push({ name: s.name, dir: path.join(dir, s.name) });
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
        out.push(...skillFolders(skillsDir));
      }
    }
  }
  return out;
}

export function skillTwins(home = os.homedir()) {
  const plugin = pluginSkills(home);
  const out = [];
  for (const g of [...globalSkills(home), ...projectSkills(home)]) {
    const real = realpathSync(g.dir);
    for (const p of plugin) {
      if (p.name !== g.name || realpathSync(p.dir) === real) continue;
      out.push({ name: g.name, global: g.dir, scope: g.scope, plugin: p.dir });
    }
  }
  return out;
}

function main() {
  const i = process.argv.indexOf('--home');
  const found = skillTwins(i > 0 ? process.argv[i + 1] : os.homedir());
  for (const f of found) console.log('skill-twins: ' + f.name + ' is listed twice, ' + f.scope + ' ' + f.global + ' and plugin ' + f.plugin + '; ' + (f.scope === 'project' ? 'a checkout developed here is linked, not installed: uninstall the plugin and add the checkout to skillLinks.sources' : 'delete the global copy, the plugin ships the current one'));
  console.log('skill-twins: ' + found.length + ' twins');
  process.exit(found.length ? 1 : 0);
}

if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
