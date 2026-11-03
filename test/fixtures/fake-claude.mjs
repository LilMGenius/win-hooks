// A stand-in Claude Code for tests and the claude-code QA case: copies of the Node binary or
// batch shims named claude that answer --version, auth status and install like Claude Code, a
// desktop-app copy that records whether it was ever started, and an offline release server.
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { platformKey } from '../../adapters/claude-code/adapter.mjs';

const win = process.platform === 'win32';
export const EXE = win ? 'claude.exe' : 'claude';

// A stand-in claude. In exe mode it is the Node binary under the name claude, which still parses
// --version itself, so it serves only install and auth status; in shim mode it is an npm-style
// batch shim on Windows or a shebang script elsewhere that also answers --version. Either way a
// preload script answers like Claude Code and leaves a marker when a desktop-app copy is started.
export const FAKE = String.raw`
const fs = require('fs'), path = require('path');
const script = process.argv[1] && fs.existsSync(process.argv[1]) && fs.statSync(process.argv[1]).isFile();
const where = script ? process.argv[1] : process.execPath;
const cmd = script ? process.argv.slice(2) : [path.basename(process.argv[1] || ''), ...process.argv.slice(2)];
if (/AnthropicClaude/.test(where)) fs.writeFileSync(process.env.FAKE_MARK, 'desktop started');
if (cmd[0] === '--version') { console.log((process.env.FAKE_VERSION || '2.1.317') + ' (Claude Code)'); process.exit(0); }
if (cmd[0] === 'auth') { console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN === '1', authMethod: process.env.FAKE_LOGGED_IN === '1' ? 'claude.ai' : 'none', apiProvider: process.env.FAKE_PROVIDER || 'firstParty' })); process.exit(process.env.FAKE_LOGGED_IN === '1' ? 0 : 1); }
if (cmd[0] === 'install') { const bin = path.join(process.env.FAKE_HOME, '.local', 'bin'); fs.mkdirSync(bin, { recursive: true }); fs.copyFileSync(process.execPath, path.join(bin, process.env.FAKE_EXE)); fs.writeFileSync(path.join(bin, 'installed-version'), cmd[1]); process.exit(0); }
process.exit(9);
`;

export function place(file, mode) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (mode === 'exe') { try { linkSync(process.execPath, file); } catch { copyFileSync(process.execPath, file); } return file; }
  const dir = path.dirname(file);
  if (win) { writeFileSync(path.join(dir, 'claude.cjs'), ''); writeFileSync(path.join(dir, 'claude.cmd'), '@"%dp0%\\claude.cjs" %*\r\n'); return path.join(dir, 'claude.cmd'); }
  writeFileSync(path.join(dir, 'claude'), '#!/usr/bin/env node\n'); chmodSync(path.join(dir, 'claude'), 0o755); return path.join(dir, 'claude');
}

export function machine(home, { desktopFirst = false, native = true, mode = 'exe', extra = {} } = {}) {
  const pre = path.join(home, 'fake-claude.cjs');
  writeFileSync(pre, FAKE);
  const nativeBin = path.join(home, '.local', 'bin');
  const desktopBin = path.join(home, 'AppData', 'Local', 'AnthropicClaude');
  if (native) place(path.join(nativeBin, EXE), mode);
  place(path.join(desktopBin, EXE), mode);
  const dirs = desktopFirst ? [desktopBin, nativeBin] : [nativeBin, desktopBin];
  const env = { PATH: [...dirs, path.dirname(process.execPath)].join(path.delimiter), PATHEXT: mode === 'exe' ? '.EXE' : '.CMD', NODE_OPTIONS: '--require ' + pre, FAKE_MARK: path.join(home, 'desktop-started'), FAKE_HOME: home, FAKE_EXE: EXE, SystemRoot: process.env.SystemRoot, ...extra };
  // PATH changes are recorded, never written to this machine's real PATH.
  const added = [];
  return { home, env, nativeBin, desktopBin, added, ctx: { env, platform: process.platform, arch: process.arch, home, addToPath: async (d) => { added.push(d); return { changed: true }; } } };
}

// Serves a release manifest and a "binary" (the Node binary under the name claude) for one
// version, and counts the requests, so the native route runs end to end offline.
export function releases(version, { corrupt = false } = {}) {
  const bytes = readFileSync(process.execPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const key = platformKey(process.platform, process.arch);
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    if (url.endsWith('/' + version + '/manifest.json')) return new Response(JSON.stringify({ version, platforms: { [key]: { checksum: corrupt ? 'f'.repeat(64) : sha256, size: bytes.length } } }), { status: 200 });
    if (url.endsWith('/' + version + '/' + key + '/' + EXE)) return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
    return new Response('not found', { status: 404 });
  };
  return { fetchImpl, requests };
}
