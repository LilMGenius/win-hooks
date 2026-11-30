import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installRecords, unlistedCheckouts } from '../scripts/unlisted-skill-checkouts.mjs';

// A hook that runs this test exports GIT_DIR and GIT_INDEX_FILE; the scratch repositories below must never write into the real one.
for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });

// A checkout under root with a commit by its configured author, optionally carrying a skill, a plugin name and remotes.
function checkout(root, name, { skill = true, plugin, author = 'person@example.invalid', remotes = {} } = {}) {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'person@example.invalid');
  git(dir, 'config', 'user.name', 'Person');
  git(dir, 'config', 'commit.gpgsign', 'false');
  if (skill) {
    mkdirSync(path.join(dir, 'skills', 'group', 'thing'), { recursive: true });
    writeFileSync(path.join(dir, 'skills', 'group', 'thing', 'SKILL.md'), '---\nname: thing\n---\n');
  }
  if (plugin) {
    mkdirSync(path.join(dir, '.claude-plugin'));
    writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: plugin }));
  }
  writeFileSync(path.join(dir, 'README.md'), name);
  git(dir, 'add', '-A');
  git(dir, '-c', `user.email=${author}`, 'commit', '-q', '-m', 'init');
  for (const [remote, url] of Object.entries(remotes)) git(dir, 'remote', 'add', remote, url);
  return dir;
}

test('a skill checkout that is not listed, installed or excluded with a reason is reported once, and every other kind passes', (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-unlisted-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const root = path.join(base, 'work');
  const listed = checkout(root, 'listed');
  checkout(root, 'as-plugin', { plugin: 'alpha' });
  checkout(root, 'fork', { remotes: { origin: 'https://example.invalid/person/tool.git', upstream: 'https://example.invalid/maker/tool.git' } });
  checkout(root, 'excluded');
  checkout(root, 'empty-reason');
  checkout(root, 'forgotten', { remotes: { origin: 'git@example.invalid:person/forgotten.git' } });
  checkout(root, 'forgotten-scratch', { remotes: { origin: 'https://example.invalid/person/forgotten' } });
  checkout(root, 'someone-elses', { author: 'other@example.invalid' });
  checkout(root, 'no-skills', { skill: false });

  const installed = installRecords({
    codexConfig: '[plugins."alpha@market"]\nenabled = true\n\n[marketplaces.maker]\nsource_type = "git"\nsource = "https://example.invalid/maker/tool.git"\n',
    claudeInstalled: null,
    claudeMarketplaces: null,
    skillLock: null,
    skillPackages: [],
  });
  const found = unlistedCheckouts({
    sources: [path.join(listed, 'skills')],
    exclude: { excluded: 'a product runtime loads these skills, never an agent', 'empty-reason': ' ' },
    installed,
    roots: [root],
  });
  assert.deepEqual(found.map((repo) => repo.dirs.map((d) => path.basename(d))).sort(), [['empty-reason'], ['forgotten', 'forgotten-scratch']]);
});

test('install records read plugin names and every source address a plugin or skill comes from', () => {
  const records = installRecords({
    codexConfig: '[plugins."beta@one"]\n[marketplaces.one]\nsource = "https://example.invalid/a/one.git"\n',
    claudeInstalled: { plugins: { 'gamma@two': [] } },
    claudeMarketplaces: { two: { source: { source: 'github', repo: 'b/two' } } },
    skillLock: { skills: { thing: { sourceUrl: 'https://example.invalid/c/three.git' } } },
    skillPackages: [{ source: 'https://example.invalid/d/four' }],
  });
  assert.deepEqual([...records.names].sort(), ['beta', 'gamma']);
  assert.deepEqual([...records.sources].sort(), ['https://example.invalid/a/one', 'https://example.invalid/c/three', 'https://example.invalid/d/four', 'https://github.com/b/two']);
});
