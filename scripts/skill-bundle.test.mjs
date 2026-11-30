// A skill bundle installs on a runner only when the leader signed it and every file matches: a tampered file or a bundle signed by any
// other key exits non-zero and writes nothing under the skills root. Keys are thrown away with the temp folder; the signer is invented.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sshKeygenProgram } from './skill-bundle.mjs';

const SCRIPT = fileURLToPath(new URL('./skill-bundle.mjs', import.meta.url));
const SIGNER = 'leader@example.invalid';
let dir, keygen, skill, leaderKey, otherKey, allowed;

const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true });
const newKey = (name) => {
  const file = path.join(dir, 'keys', name);
  const made = spawnSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file], { encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);
  return file;
};
const pack = (key, out) => {
  const done = run('pack', skill, '--key-file', key, '--out', out);
  assert.equal(done.status, 0, done.stderr);
  return out;
};
const filesUnder = (root, rel = '') => readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(root, rel ? rel + '/' + e.name : e.name) : [rel ? rel + '/' + e.name : e.name])).sort();

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-skill-bundle-test-'));
  keygen = await sshKeygenProgram();
  mkdirSync(path.join(dir, 'keys'));
  leaderKey = newKey('leader');
  otherKey = newKey('other');
  allowed = path.join(dir, 'allowed_signers');
  writeFileSync(allowed, SIGNER + ' ' + readFileSync(leaderKey + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ') + '\n');
  skill = path.join(dir, 'src', 'example-skill');
  mkdirSync(path.join(skill, 'references', 'deep'), { recursive: true });
  writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: example-skill\ndescription: An invented skill for the bundle test.\n---\nBody line.\r\nCRLF kept.\n');
  writeFileSync(path.join(skill, 'references', 'notes with space.md'), 'notes\n');
  writeFileSync(path.join(skill, 'references', 'deep', 'blob.bin'), Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37) & 255)));
  writeFileSync(path.join(skill, 'references', 'empty.txt'), '');
});

after(() => rmSync(dir, { recursive: true, force: true }));

test('a good bundle installs every file byte-identical, and a second install replaces the first', () => {
  const bundle = pack(leaderKey, path.join(dir, 'good.agenv-skill'));
  const root = path.join(dir, 'runner-good', 'skills');
  const done = run('install', bundle, '--allowed-signers', allowed, '--skills-root', root);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /signed by leader@example\.invalid/);
  const installed = path.join(root, 'example-skill');
  assert.deepEqual(filesUnder(installed), filesUnder(skill));
  for (const rel of filesUnder(skill)) assert.equal(hash(path.join(installed, rel)), hash(path.join(skill, rel)), rel);
  writeFileSync(path.join(installed, 'stale.txt'), 'left from an older copy');
  assert.equal(run('install', bundle, '--allowed-signers', allowed, '--skills-root', root).status, 0);
  assert.deepEqual(filesUnder(installed), filesUnder(skill));
  assert.deepEqual(readdirSync(root), ['example-skill']);
});

test('a bundle with one byte of one file changed exits non-zero and writes nothing', () => {
  const bundle = pack(leaderKey, path.join(dir, 'tampered.agenv-skill'));
  const bytes = readFileSync(bundle);
  bytes[bytes.length - 10] ^= 1;
  writeFileSync(bundle, bytes);
  const root = path.join(dir, 'runner-tampered', 'skills');
  const done = run('install', bundle, '--allowed-signers', allowed, '--skills-root', root);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /does not match the hash/);
  assert.equal(existsSync(path.join(dir, 'runner-tampered')), false);
});

test('a manifest edited to match a changed file fails its signature and writes nothing', () => {
  const bundle = pack(leaderKey, path.join(dir, 'remanifest.agenv-skill'));
  const text = readFileSync(bundle).toString('latin1');
  const original = hash(path.join(skill, 'SKILL.md'));
  writeFileSync(bundle, Buffer.from(text.replace(original, 'f'.repeat(64)), 'latin1'));
  const root = path.join(dir, 'runner-remanifest', 'skills');
  const done = run('install', bundle, '--allowed-signers', allowed, '--skills-root', root);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /signature does not verify/);
  assert.equal(existsSync(path.join(dir, 'runner-remanifest')), false);
});

test('a bundle signed by a key the runner does not allow exits non-zero and writes nothing', () => {
  const bundle = pack(otherKey, path.join(dir, 'other.agenv-skill'));
  const root = path.join(dir, 'runner-other', 'skills');
  const done = run('install', bundle, '--allowed-signers', allowed, '--skills-root', root);
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /signature does not verify/);
  assert.equal(existsSync(path.join(dir, 'runner-other')), false);
});

test('agenv machine skills packs on the leader and installs on the runner, and refuses another signer with nothing written', async () => {
  const { main } = await import('../bin/agenv.mjs');
  const env = { ...process.env, AGENV_STATE_ROOT: path.join(dir, 'state') };
  const bundle = path.join(dir, 'cli.agenv-skill');
  const packed = await main(['machine', 'skills', 'pack', skill, '--key-file', leaderKey, '--out', bundle], env);
  assert.equal(packed.exitCode, 0, packed.text);
  const root = path.join(dir, 'runner-cli', 'skills');
  const installed = await main(['machine', 'skills', 'install', bundle, allowed, '--root', root], env);
  assert.equal(installed.exitCode, 0, installed.text);
  for (const rel of filesUnder(skill)) assert.equal(hash(path.join(root, 'example-skill', rel)), hash(path.join(skill, rel)), rel);
  const other = pack(otherKey, path.join(dir, 'cli-other.agenv-skill'));
  const refused = await main(['machine', 'skills', 'install', other, allowed, '--root', path.join(dir, 'runner-cli-other', 'skills')], env);
  assert.equal(refused.exitCode, 5);
  assert.match(refused.text, /signature does not verify/);
  assert.equal(existsSync(path.join(dir, 'runner-cli-other')), false);
  assert.equal((await main(['machine', 'skills', 'install', bundle], env)).exitCode, 2);
});

test('an allowed signers file with a second key is refused before anything is read', () => {
  const two = path.join(dir, 'allowed_two');
  writeFileSync(two, readFileSync(allowed, 'utf8') + 'other@example.invalid ' + readFileSync(otherKey + '.pub', 'utf8').trim().split(/\s+/).slice(0, 2).join(' ') + '\n');
  const bundle = pack(leaderKey, path.join(dir, 'two.agenv-skill'));
  const done = run('install', bundle, '--allowed-signers', two, '--skills-root', path.join(dir, 'runner-two', 'skills'));
  assert.notEqual(done.status, 0);
  assert.match(done.stderr, /holds 2 keys/);
  assert.equal(existsSync(path.join(dir, 'runner-two')), false);
});
