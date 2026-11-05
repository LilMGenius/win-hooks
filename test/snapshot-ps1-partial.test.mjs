import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// scripts/snapshot.ps1 copies whole files. An entry naming only or omit keeps part of a file that
// also holds account state (~/.claude.json), so snapshot.ps1 leaves it to agenv save; it once
// copied the whole file, account history included, into the profile.
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'snapshot.ps1');
const pwsh = (() => { try { execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['pwsh'], { stdio: 'ignore' }); return 'pwsh'; } catch { return null; } })();

test('snapshot.ps1 never copies a file whose profile entry names only or omit', { skip: !pwsh && 'pwsh is not on PATH', timeout: 120_000 }, (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-snapps1-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const data = path.join(root, 'data');
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {}, userID: 'acct-0001' }));
  writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ theme: 'dark', deviceId: 'dev-0001' }));
  writeFileSync(path.join(data, 'manifest.json'), JSON.stringify({ files: [{ repo: 'configs/claude/mcp-servers.json', live: '{HOME}/.claude.json', only: ['mcpServers'] }, { repo: 'configs/app/settings.json', live: '{HOME}/settings.json', omit: ['deviceId'] }], dirs: [] }));
  // The later stages need a full bootstrap manifest; only what the files stage wrote is read here.
  spawnSync(pwsh, ['-NoProfile', '-File', script, '-DataRoot', data], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 110_000 });
  assert.equal(existsSync(path.join(data, 'configs/claude/mcp-servers.json')), false);
  assert.equal(existsSync(path.join(data, 'configs/app/settings.json')), false);
});

