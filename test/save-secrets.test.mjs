import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { save } from '../src/commands/save.mjs';
import { machine } from '../src/commands/context.mjs';
import { prepareSave } from '../src/save.mjs';
import { applyLoad, planLoad } from '../src/load.mjs';
import { openJournal } from '../src/journal.mjs';
import { heldKeys, signingAdapter } from '../src/signing.mjs';
import { validate } from '../src/schema.mjs';
import { profileEntries } from '../src/profiles/files.mjs';

// Secrets a person keeps on purpose (an identity register, a signing key's files) reach their
// profile only when the profile names them, the save includes secrets, and GitHub reports the
// profile's remote private; every other path keeps the old refusal.

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-secrets-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });

function setup(t, profile, files = {}) {
  const home = tmp(t, 'home');
  const dataRoot = tmp(t, 'data');
  for (const [rel, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); writeFileSync(path.join(home, rel), text); }
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(profile, null, 2) + '\n');
  return { home, dataRoot };
}

const keyProfile = (keyMaterial) => ({ files: [], dirs: [{ repo: 'secrets/gpg/private-keys-v1.d', live: '{HOME}/.gnupg/private-keys-v1.d', optional: true, ...(keyMaterial ? { keyMaterial: true } : {}) }], tools: [] });

test('a key store stays refused unless the profile marks it keyMaterial, and stays out without secrets', async (t) => {
  const { home, dataRoot } = setup(t, keyProfile(false), { '.gnupg/private-keys-v1.d/ABCD.key': 'k' });
  const plain = await prepareSave({ dataRoot, profile: keyProfile(false), home, includeSecrets: true });
  assert.deepEqual(plain.preview.refused.map((r) => r.repo), ['secrets/gpg/private-keys-v1.d/ABCD.key']);
  const marked = await prepareSave({ dataRoot, profile: keyProfile(true), home, includeSecrets: true });
  assert.deepEqual(marked.preview.changes.map((c) => c.path), ['secrets/gpg/private-keys-v1.d/ABCD.key']);
  const without = await prepareSave({ dataRoot, profile: keyProfile(true), home });
  assert.deepEqual([without.preview.changes, without.preview.authRequirements.map((a) => a.repo)], [[], ['secrets/gpg/private-keys-v1.d']]);
  const outside = { files: [{ repo: 'configs/gpg/ABCD.key', live: '{HOME}/.gnupg/private-keys-v1.d/ABCD.key', keyMaterial: true }], dirs: [] };
  assert.equal((await prepareSave({ dataRoot, profile: outside, home, includeSecrets: true })).preview.refused.length, 1, 'keyMaterial outside secrets/ is still refused');
});

function m(t, remote) {
  const out = machine({ 'state-root': tmp(t, 'state') }, process.env);
  return { ...out, remoteOf: remote };
}

const answers = {
  private: async () => ({ repository: 'o/p', visibility: 'private' }),
  public: async () => ({ repository: 'o/p', visibility: 'public' }),
  internal: async () => ({ repository: 'o/p', visibility: 'internal' }),
  silent: async () => ({ repository: 'o/p', visibility: null }),
  noRemote: async () => ({ repository: null, visibility: null }),
  unreachable: async () => { throw new Error('gh is not on PATH'); },
};

test('secrets are saved only when GitHub reports the remote private, and refused when it cannot say', async (t) => {
  for (const [name, remote] of Object.entries(answers)) {
    const { home, dataRoot } = setup(t, keyProfile(true), { '.gnupg/private-keys-v1.d/ABCD.key': 'k' });
    const mm = { ...m(t, remote), home };
    const r = await save({ 'data-root': dataRoot, 'include-secrets': true }, mm);
    if (name === 'private') {
      assert.equal(r.status, 'needs-consent', name);
      const done = await save({ 'data-root': dataRoot, 'include-secrets': true, approve: r.preview.digest }, mm);
      assert.deepEqual(done.written, ['secrets/gpg/private-keys-v1.d/ABCD.key'], name);
    } else {
      assert.equal(r.status, 'failed', name);
      assert.equal(r.exitCode, 5, name);
      assert.deepEqual(r.preview.refused.map((x) => x.repo), ['secrets/'], name);
      assert.equal(existsSync(path.join(dataRoot, 'secrets')), false, name + ' wrote nothing');
    }
  }
  const { home, dataRoot } = setup(t, keyProfile(true), { '.gnupg/private-keys-v1.d/ABCD.key': 'k' });
  const r = await save({ 'data-root': dataRoot }, { ...m(t, answers.public), home });
  assert.equal(r.status, 'satisfied', 'a save without secrets never asks for the remote');
});

test('a held record joins the save while it differs from its committed copy, and a local file never does', async (t) => {
  const profile = { files: [], dirs: [], tools: [], held: ['secrets/identity.json'] };
  const { home, dataRoot } = setup(t, profile);
  git(dataRoot, 'init', '-q', '-b', 'main');
  mkdirSync(path.join(dataRoot, 'secrets'));
  writeFileSync(path.join(dataRoot, 'secrets/identity.json'), '{"name":"A"}\n');
  writeFileSync(path.join(dataRoot, 'secrets/identity.local.json'), '{"id":"x"}\n');
  const mm = { ...m(t, answers.private), home };
  assert.deepEqual((await save({ 'data-root': dataRoot }, mm)).preview.authRequirements.map((a) => a.repo), ['secrets/identity.json']);
  const first = await save({ 'data-root': dataRoot, 'include-secrets': true }, mm);
  assert.deepEqual(first.preview.changes.map((c) => c.path), ['secrets/identity.json']);
  const done = await save({ 'data-root': dataRoot, 'include-secrets': true, approve: first.preview.digest }, mm);
  assert.deepEqual(done.written, ['secrets/identity.json']);
  git(dataRoot, 'add', '--', 'manifest.json', 'secrets/identity.json');
  git(dataRoot, 'commit', '-q', '-m', 'x');
  const again = await save({ 'data-root': dataRoot, 'include-secrets': true }, mm);
  assert.equal(again.status, 'satisfied', JSON.stringify(again.preview));
  assert.equal(validate('profile-manifest', { held: ['secrets/identity.local.json'] }).ok, false, 'a .local record cannot be held');
});

// CLIProxyAPI keeps its request logs, request bodies included, beside the account files in its
// auth directory; a save with secrets once took every log into the profile.
test('the CLIProxyAPI auth directory saves its account files and none of its logs', async (t) => {
  const profile = { ...profileEntries(['cli-proxy-api']), tools: [] };
  const { home, dataRoot } = setup(t, profile, { '.cli-proxy-api/claude-a.json': '{}', '.cli-proxy-api/logs/error-1.log': 'body', '.cli-proxy-api/logs/parts/body-1.tmp': 'body' });
  const prepared = await prepareSave({ dataRoot, profile, home, includeSecrets: true, cliProxyApiHome: path.join(home, 'cpa') });
  assert.deepEqual(prepared.preview.changes.map((c) => c.path), ['secrets/cli-proxy-api-auth/claude-a.json']);
});

test('a load with secrets imports a signing key gpg lacks after its key files are written, and not otherwise', (t) => {
  const fpr = '0123456789ABCDEF0123456789ABCDEF01234567';
  const profile = { ...keyProfile(true), signingKeys: { repo: 'secrets/gpg', keys: [fpr] } };
  const { home, dataRoot } = setup(t, profile);
  mkdirSync(path.join(dataRoot, 'secrets/gpg/private-keys-v1.d'), { recursive: true });
  writeFileSync(path.join(dataRoot, 'secrets/gpg/private-keys-v1.d/ABCD.key'), 'k');
  writeFileSync(path.join(dataRoot, 'secrets/gpg/public-keys.asc'), 'p');
  const plan = (signing, includeSecrets = true) => planLoad({ dataRoot, profile, home, includeSecrets, toolPlan: [], signing }).plan.actions;
  const actions = plan({ gpg: 'gpg', held: [] });
  const fileId = actions.find((a) => a.action.inputs.repo === 'secrets/gpg/private-keys-v1.d/ABCD.key').action.actionId;
  const imp = actions.find((a) => a.action.adapterId === 'signing-keys');
  assert.deepEqual([imp.action.inputs.keys, imp.runsAfter], [fpr, [fileId]]);
  assert.equal(plan({ gpg: 'gpg', held: [fpr] }).some((a) => a.action.adapterId === 'signing-keys'), false, 'a key gpg already holds is not imported');
  assert.equal(plan({ gpg: null, held: [] }).find((a) => a.action.adapterId === 'signing-keys').blocked?.code, 'missing-manager', 'without gpg the import is planned blocked');
  assert.equal(plan(null, false).length, 0, 'without secrets nothing of the key is loaded');
});


test('signing import waits for Git installed in the same load', (t) => {
  const fpr = '0123456789ABCDEF0123456789ABCDEF01234567';
  const profile = { ...keyProfile(true), git: { gpgProgram: { windows: 'C:/Program Files/Git/usr/bin/gpg.exe' } }, signingKeys: { repo: 'secrets/gpg', keys: [fpr] } };
  const { home, dataRoot } = setup(t, profile);
  mkdirSync(path.join(dataRoot, 'secrets/gpg'), { recursive: true });
  const toolPlan = [{ id: 'git', operation: 'install', version: '1.0.0', after: [], state: null }];
  const actions = planLoad({ dataRoot, profile, home, platform: 'win32', includeSecrets: true, toolPlan, signing: { gpg: null, held: [] } }).plan.actions;
  const install = actions.find((a) => a.action.adapterId === 'git');
  const imp = actions.find((a) => a.action.adapterId === 'signing-keys');
  assert.equal(imp.blocked, undefined);
  assert.ok(imp.runsAfter.includes(install.action.actionId));
});

// Measured 2026-11-06 on the clean Windows guest: agenv installs MinGit, which ships no gpg, and the
// gpg the profile names comes with Git for Windows from the winget list, which ran after the import.
test('signing import waits for Git for Windows from the winget list of the same load', (t) => {
  const fpr = '0123456789ABCDEF0123456789ABCDEF01234567';
  const profile = { ...keyProfile(true), git: { gpgProgram: { windows: 'C:/Program Files/Git/usr/bin/gpg.exe' } }, signingKeys: { repo: 'secrets/gpg', keys: [fpr] } };
  const { home, dataRoot } = setup(t, profile);
  mkdirSync(path.join(dataRoot, 'secrets/gpg'), { recursive: true });
  const lists = [{ id: 'list:packageLists.wingetPackages:Git.Git', adapterId: 'lists', operation: 'configure', inputs: { list: 'packageLists.wingetPackages', item: 'Git.Git' }, writes: ['package:winget/Git.Git'], after: [], permissions: ['network', 'write-home'] }];
  const actions = planLoad({ dataRoot, profile, home, platform: 'win32', includeSecrets: true, toolPlan: [], signing: { gpg: null, held: [] }, lists }).plan.actions;
  const git = actions.find((a) => a.action.inputs.item === 'Git.Git');
  const imp = actions.find((a) => a.action.adapterId === 'signing-keys');
  assert.equal(imp.blocked, undefined);
  assert.ok(imp.runsAfter?.includes(git.action.actionId), 'the import runs after Git for Windows installs');
});

test('a Git install makes gpg available to the same load and the imported secret is listed', async (t) => {
  const fpr = '0123456789ABCDEF0123456789ABCDEF01234567';
  const { home, dataRoot } = setup(t, keyProfile(true));
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const target = path.join(bin, process.platform === 'win32' ? 'gpg.exe' : 'gpg');
  const log = path.join(home, 'calls');
  const source = path.join(home, 'fake.cs');
  const built = path.join(home, 'fake.exe');
  if (process.platform === 'win32') {
    writeFileSync(source, 'using System; using System.IO; class P { static void Main(string[] a) { File.AppendAllText(Environment.GetEnvironmentVariable("FAKE_LOG"), String.Join(" ",a)+"\\n"); if (Array.IndexOf(a,"--list-secret-keys")>=0 && File.Exists(Environment.GetEnvironmentVariable("FAKE_IMPORTED"))) Console.WriteLine("fpr:::::::::' + fpr + ':"); if (Array.IndexOf(a,"--import")>=0) File.WriteAllText(Environment.GetEnvironmentVariable("FAKE_IMPORTED"),"yes"); } }');
    execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'), ['/nologo', '/out:' + built, source]);
  } else {
    writeFileSync(built, '#!/bin/sh\necho "$*" >> "$FAKE_LOG"\ncase " $* " in *" --import "*) : > "$FAKE_IMPORTED";; *" --list-secret-keys "*) test ! -f "$FAKE_IMPORTED" || echo fpr:::::::::' + fpr + ':;; esac\n', { mode: 0o755 });
  }
  const profile = { ...keyProfile(true), git: { gpgProgram: { windows: target } }, signingKeys: { repo: 'secrets/gpg', keys: [fpr] } };
  mkdirSync(path.join(dataRoot, 'secrets/gpg/private-keys-v1.d'), { recursive: true });
  writeFileSync(path.join(dataRoot, 'secrets/gpg/private-keys-v1.d/ABCD.key'), 'key');
  writeFileSync(path.join(dataRoot, 'secrets/gpg/public-keys.asc'), 'public');
  writeFileSync(path.join(dataRoot, 'secrets/gpg/ownertrust.txt'), 'trust');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH')), PATH: bin, FAKE_LOG: log, FAKE_IMPORTED: path.join(home, 'imported') };
  const signing = await heldKeys({ keys: [fpr], env, platform: process.platform });
  assert.equal(signing.gpg, null);
  const tool = process.platform === 'win32' ? 'git' : 'gpg';
  const planned = planLoad({ dataRoot, profile, home, platform: process.platform, includeSecrets: true, toolPlan: [{ id: tool, operation: 'install', version: '1.0.0', after: [], state: null }], signing });
  const stateRoot = path.join(home, 'state');
  const gitAdapter = { async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, async apply(action) { copyFileSync(built, target); return { status: 'changed', summary: 'installed fake Git', changedResources: action.resourceKeys, rollbackCapability: 'none' }; } };
  const result = await applyLoad({ planned, approval: planned.digest, stateRoot, journal: openJournal({ stateRoot, home }), adapters: { [tool]: gitAdapter, 'signing-keys': signingAdapter({ dataRoot, gpg: signing.gpg, configuredGpg: target, env, platform: process.platform }) } });
  assert.equal(result.exitCode, 0, JSON.stringify(result.results));
  assert.deepEqual((await heldKeys({ keys: [fpr], env, platform: process.platform, gpg: target })).held, [fpr]);
  assert.match(readFileSync(log, 'utf8'), /--list-secret-keys/);
});
