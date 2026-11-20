import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillTwins } from './skill-twins.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skill-twins.mjs');

function skill(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), 'x\n');
  return dir;
}

function fakeHome() {
  const home = mkdtempSync(path.join(os.tmpdir(), 'vg-twins-'));
  const codexPlugin = path.join(home, '.codex', 'plugins', 'cache', 'mkt', 'codexclaw');
  skill(path.join(codexPlugin, '0.2.9', 'skills', 'dev-visualizer'));
  skill(path.join(codexPlugin, '0.2.43+codex.1', 'skills', 'dev-visualizer'));
  skill(path.join(codexPlugin, '0.2.43+codex.1', 'skills', 'pabcd'));
  skill(path.join(home, '.claude', 'plugins', 'cache', 'mkt', 'omo', '1.0.0', 'skills', 'git-master'));
  return { home, current: path.join(codexPlugin, '0.2.43+codex.1', 'skills'), old: path.join(codexPlugin, '0.2.9', 'skills') };
}

test('a clean home with unrelated global skills has no twins', () => {
  const { home } = fakeHome();
  skill(path.join(home, '.agents', 'skills', 'headless-reap'));
  skill(path.join(home, '.codex', 'skills', '.system', 'dev-visualizer'));
  assert.deepEqual(skillTwins(home), []);
});

test('a global folder named like a plugin skill is a twin in each global root', () => {
  const { home, current } = fakeHome();
  skill(path.join(home, '.agents', 'skills', 'dev-visualizer'));
  skill(path.join(home, '.claude', 'skills', 'git-master'));
  const found = skillTwins(home);
  assert.deepEqual(found.map((f) => f.name).sort(), ['dev-visualizer', 'git-master']);
  const dev = found.find((f) => f.name === 'dev-visualizer');
  assert.equal(dev.global, path.join(home, '.agents', 'skills', 'dev-visualizer'));
  assert.equal(dev.plugin, path.join(current, 'dev-visualizer'));
});

test('only the newest plugin version counts', () => {
  const { home } = fakeHome();
  skill(path.join(home, '.agents', 'skills', 'old-only'));
  skill(path.join(home, '.codex', 'plugins', 'cache', 'mkt', 'codexclaw', '0.2.9', 'skills', 'old-only'));
  assert.deepEqual(skillTwins(home), []);
});

test('a junction into the plugin skill itself is not a twin', () => {
  const { home, current } = fakeHome();
  mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
  symlinkSync(path.join(current, 'dev-visualizer'), path.join(home, '.agents', 'skills', 'dev-visualizer'), 'junction');
  assert.deepEqual(skillTwins(home), []);
});

test('a junction into some other folder with a plugin skill name is still a twin', () => {
  const { home } = fakeHome();
  const elsewhere = skill(path.join(home, 'repo', 'dev-visualizer'));
  mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
  symlinkSync(elsewhere, path.join(home, '.agents', 'skills', 'dev-visualizer'), 'junction');
  assert.equal(skillTwins(home).length, 1);
});

test('the CLI exits 1 with one line naming both locations, 0 on a clean home', () => {
  const { home } = fakeHome();
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--home', home], { encoding: 'utf8' }).status, 0);
  skill(path.join(home, '.agents', 'skills', 'dev-visualizer'));
  const run = spawnSync(process.execPath, [SCRIPT, '--home', home], { encoding: 'utf8' });
  assert.equal(run.status, 1);
  const lines = run.stdout.split(/\r?\n/).filter((l) => l.includes('dev-visualizer'));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(path.join(home, '.agents', 'skills', 'dev-visualizer')));
  assert.ok(lines[0].includes(path.join('0.2.43+codex.1', 'skills', 'dev-visualizer')));
});

// openflirt (2026-11-20): a plugin that files its skills one level deep by area (skills/<area>/<skill>) was read as
// skills named after the areas, so a global junction to the checkout's skill never matched its installed copy.
function areaPlugin(home) {
  const base = path.join(home, '.codex', 'plugins', 'cache', 'mkt', 'areaplug', '0.1.0', 'skills');
  skill(path.join(base, 'intake', 'kakao-reader'));
  return base;
}

test('a plugin that files skills by area is read by skill name, so a global copy of one is a twin', () => {
  const { home } = fakeHome();
  const base = areaPlugin(home);
  assert.deepEqual(skillTwins(home), []);
  const elsewhere = skill(path.join(home, 'repo', 'skills', 'intake', 'kakao-reader'));
  mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
  symlinkSync(elsewhere, path.join(home, '.agents', 'skills', 'kakao-reader'), 'junction');
  const found = skillTwins(home);
  assert.deepEqual(found.map((f) => f.name), ['kakao-reader']);
  assert.equal(found[0].plugin, path.join(base, 'intake', 'kakao-reader'));
});

function trustProject(home, project) {
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  writeFileSync(path.join(home, '.codex', 'config.toml'), '[projects."' + project.replaceAll('\\', '\\\\') + '"]\ntrust_level = "trusted"\n');
}

test('a trusted project whose own skill links duplicate an installed plugin skill is a twin, and a link into the plugin copy is not', () => {
  const { home } = fakeHome();
  areaPlugin(home);
  const project = path.join(home, 'work', 'app');
  const real = skill(path.join(project, 'skills', 'intake', 'kakao-reader'));
  mkdirSync(path.join(project, '.agents', 'skills'), { recursive: true });
  symlinkSync(real, path.join(project, '.agents', 'skills', 'kakao-reader'), 'junction');
  assert.deepEqual(skillTwins(home), [], 'a project nobody trusted is not read');
  trustProject(home, project);
  const found = skillTwins(home);
  assert.equal(found.length, 1);
  assert.equal(found[0].scope, 'project');
  assert.equal(found[0].global, path.join(project, '.agents', 'skills', 'kakao-reader'));
});
