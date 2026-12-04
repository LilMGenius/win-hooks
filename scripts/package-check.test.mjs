import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkPackage } from './package-check.mjs';

const include = ['README.md', 'scripts/'];

// A throwaway repository shaped like the product: an allowlist, a package published with provenance and one script.
function fixture(t, { files = include } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args]).toString().trim();
  const write = (rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text); };
  git('init', '-q');
  write('packaging/allowlist.json', JSON.stringify({ include }));
  write('package.json', JSON.stringify({ name: 'fixture', version: '0.0.0', publishConfig: { access: 'public', provenance: true }, files }));
  write('README.md', 'fixture\n');
  write('scripts/run.mjs', 'export const ok = true;\n');
  git('add', '-A');
  git('commit', '-qm', 'fixture');
  return { root, git, write };
}

test('a payload equal to the allowlist with no private data passes', (t) => {
  const { root } = fixture(t);
  assert.deepEqual(checkPackage(root), []);
});

test('a canary nested inside an allowlisted directory is refused', (t) => {
  const { root, git, write } = fixture(t);
  write('scripts/deep/nested/data.json', JSON.stringify({ token: 'AGENV_CANARY_' + 'X7Q2M9K4' }));
  git('add', '-A');
  assert.match(checkPackage(root).join('\n'), /planted canary in payload: scripts\/deep\/nested\/data\.json/);
});

test('a symlink that escapes the package root is refused', (t) => {
  const { root, git } = fixture(t);
  const blob = execFileSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], { input: '../../outside/secret.txt' }).toString().trim();
  git('update-index', '--add', '--cacheinfo', '120000,' + blob + ',scripts/escape');
  assert.match(checkPackage(root).join('\n'), /symlink escapes the package root: scripts\/escape/);
});

test('private profile data tracked by accident is refused, even after deletion', (t) => {
  const { root, git, write } = fixture(t);
  write('scripts/configs/codex/config.toml', 'model = "x"\n');
  git('add', '-A');
  assert.match(checkPackage(root).join('\n'), /private path in payload: scripts\/configs\/codex\/config\.toml/);
  git('commit', '-qm', 'leak');
  git('rm', '-rq', 'scripts/configs');
  git('commit', '-qm', 'remove');
  assert.match(checkPackage(root).join('\n'), /history holds a private path: scripts\/configs\/codex\/config\.toml/);
});

test('a home path in an allowlisted file is refused', (t) => {
  const { root, git, write } = fixture(t);
  write('scripts/where.txt', 'C:' + '\\Users\\' + 'someone\\.codex\n');
  git('add', '-A');
  assert.match(checkPackage(root).join('\n'), /home path in payload: scripts\/where\.txt/);
});

test('package.json files that drift from the allowlist fail', (t) => {
  const { root } = fixture(t, { files: ['README.md', 'scripts/', 'extra/'] });
  assert.match(checkPackage(root).join('\n'), /package\.json files differs from packaging\/allowlist\.json include/);
});

test('a plugin manifest, marketplace entry or nested plugin package.json at another version than package.json fails', (t) => {
  const { root, git, write } = fixture(t);
  write('.claude-plugin/plugin.json', JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  write('plugins/p/.codex-plugin/plugin.json', JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  write('plugins/p/package.json', JSON.stringify({ name: '@fixture/p', version: '0.0.0', private: true }));
  write('.claude-plugin/marketplace.json', JSON.stringify({ name: 'fixture', plugins: [{ name: 'fixture', source: './plugins/p', version: '0.0.0' }] }));
  git('add', '-A');
  assert.deepEqual(checkPackage(root), []);
  write('plugins/p/.codex-plugin/plugin.json', JSON.stringify({ name: 'fixture', version: '1.18.0' }));
  write('plugins/p/package.json', JSON.stringify({ name: '@fixture/p', version: '1.18.0', private: true }));
  write('.claude-plugin/marketplace.json', JSON.stringify({ name: 'fixture', plugins: [{ name: 'fixture', source: './plugins/p', version: '1.18.0' }] }));
  assert.deepEqual(checkPackage(root).filter((p) => p.startsWith('plugin version')), ['plugin version differs from package.json 0.0.0: .claude-plugin/marketplace.json', 'plugin version differs from package.json 0.0.0: plugins/p/.codex-plugin/plugin.json', 'plugin version differs from package.json 0.0.0: plugins/p/package.json']);
});

test('this repository ships one version: every plugin manifest and nested package.json reads the root version', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  assert.deepEqual(checkPackage(root).filter((p) => p.startsWith('plugin version')), []);
});

test('a private package, or one that publishes without provenance, fails', (t) => {
  const { root, write } = fixture(t);
  write('package.json', JSON.stringify({ name: 'fixture', version: '0.0.0', private: true, files: include }));
  assert.match(checkPackage(root).join('\n'), /package\.json is private/);
  write('package.json', JSON.stringify({ name: 'fixture', version: '0.0.0', publishConfig: { access: 'public' }, files: include }));
  assert.match(checkPackage(root).join('\n'), /must publish public with provenance/);
});
