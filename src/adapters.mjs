// The adapter registry and the read-only route detector every command-line tool shares.
// An adapter names one tool and how it is observed; detection only reads: it lists PATH, reads
// file headers and runs the tool's own version query through src/runtime.mjs. Installed,
// executable, reachable and authenticated are separate observations, and anything detection
// cannot settle (two executables on PATH, a manager it does not recognise, a file it cannot
// run) is reported as an ambiguity instead of a guess.
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { probe, run } from './runtime.mjs';

export const OPERATIONS = Object.freeze(['detect', 'install', 'configure', 'update', 'repair', 'auth', 'service', 'uninstall']);
// Capabilities that read a person's records rather than tool state. They run only when the
// caller selects that adapter by id, never as part of a broad inventory.
export const SENSITIVE_CAPABILITIES = Object.freeze(['browser-history', 'records']);
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function defineAdapter(spec) {
  if (!ID.test(spec?.id ?? '')) throw new Error('adapter id is not a lowercase identifier: ' + spec?.id);
  if (typeof spec.detect !== 'function') throw new Error('adapter ' + spec.id + ' has no detect');
  const capabilities = [...(spec.capabilities ?? [])];
  return Object.freeze({ ...spec, capabilities });
}

export function createRegistry(adapters) {
  const byId = new Map();
  for (const a of adapters) {
    if (byId.has(a.id)) throw new Error('adapter registered twice: ' + a.id);
    byId.set(a.id, a);
  }
  return Object.freeze({ ids: () => [...byId.keys()].sort(), get: (id) => byId.get(id) });
}

// Where an executable came from, read from its real path. Order matters: the first rule
// whose pattern matches names the manager; no match leaves the manager unknown.
const MANAGER_RULES = [
  ['agenv', /[\\/]agenv[\\/]tools[\\/]/i],
  ['npm', /[\\/]node_modules[\\/]|[\\/]npm[\\/][^\\/]+$|[\\/]AppData[\\/]Roaming[\\/]npm[\\/]/i],
  ['winget', /[\\/]WinGet[\\/](Packages|Links)[\\/]/i],
  ['scoop', /[\\/]scoop[\\/](apps|shims)[\\/]/i],
  ['chocolatey', /[\\/]chocolatey[\\/]/i],
  ['msix', /[\\/]WindowsApps[\\/]/i],
  ['homebrew', /^\/(opt\/homebrew|usr\/local\/(Cellar|Homebrew|bin))\//],
  ['nvm', /[\\/]\.nvm[\\/]|[\\/]nvm[\\/]v\d/i],
  ['volta', /[\\/]\.volta[\\/]|[\\/]Volta[\\/]/i],
  ['cargo', /[\\/]\.cargo[\\/]bin[\\/]/],
  ['uv', /[\\/]uv[\\/]tools[\\/]|[\\/]\.local[\\/]share[\\/]uv[\\/]/],
  ['system-package', /^\/(usr\/bin|usr\/sbin|bin|sbin)\//],
  ['vendor-installer', /^[A-Za-z]:[\\/]Program Files( \(x86\))?[\\/]/i],
];

export function classifyManager(realPath) {
  const hit = MANAGER_RULES.find(([, pattern]) => pattern.test(realPath));
  return hit ? hit[0] : null;
}

// Machine type from the file's own header: PE on Windows, ELF on Linux, Mach-O on macOS.
export function architectureOf(header) {
  const b = Buffer.from(header);
  if (b.length >= 2 && b[0] === 0x23 && b[1] === 0x21) return 'script';
  if (b.length >= 0x40 && b[0] === 0x4d && b[1] === 0x5a) {
    const pe = b.readUInt32LE(0x3c);
    if (pe + 6 > b.length || b.readUInt32LE(pe) !== 0x00004550) return 'unknown';
    return { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'x86' }[b.readUInt16LE(pe + 4)] ?? 'unknown';
  }
  if (b.length >= 20 && b.readUInt32BE(0) === 0x7f454c46) {
    const machine = b[5] === 2 ? b.readUInt16BE(18) : b.readUInt16LE(18);
    return { 0x3e: 'x64', 0xb7: 'arm64', 0x03: 'x86' }[machine] ?? 'unknown';
  }
  if (b.length >= 8 && b.readUInt32LE(0) === 0xfeedfacf) return { 0x01000007: 'x64', 0x0100000c: 'arm64' }[b.readUInt32LE(4)] ?? 'unknown';
  if (b.length >= 4 && b.readUInt32BE(0) === 0xcafebabe) return 'universal';
  return 'unknown';
}

async function readHeader(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Every PATH match for a command, in PATH order, the first being the one a shell would run.
export async function whichAll(command, { env = process.env, platform = process.platform } = {}) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const dirs = (env[key] ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  const found = [];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      try {
        const st = await fs.stat(candidate);
        if (st.isFile() && !found.includes(candidate)) found.push(candidate);
      } catch (e) {
        // A Windows app execution alias (WindowsApps\winget.exe) refuses stat and realpath with
        // EACCES while starting normally, so the link itself is what proves it is there.
        if (e.code !== 'EACCES') continue;
        const lst = await fs.lstat(candidate).catch(() => null);
        if (lst && !lst.isDirectory() && !found.includes(candidate)) found.push(candidate);
      }
    }
  }
  return found;
}

// An npm shim on Windows is a batch file the runtime will not start; its target script is
// named in the file, so the version query runs that script under Node instead. A package that
// ships a native program (opencode-ai 1.19.5) gets a shim starting that .exe, which runs as itself.
async function shimTarget(file) {
  const text = await fs.readFile(file, 'utf8');
  // The shim spells its path with backslashes; joined per segment, it is a path on any platform.
  const at = (rel) => path.join(path.dirname(file), ...rel.split('\\'));
  const native = text.match(/"%(?:dp0|~dp0)%\\([^"]+\.exe)"\s+%\*/i);
  if (native) return { native: at(native[1]) };
  const m = text.match(/"%(?:dp0|~dp0)%\\([^"]+\.(?:c|m)?js)"/i);
  if (m) return at(m[1]);
  // npm 11's own npm.cmd names its scripts in variables and starts one of them on the line that
  // passes the arguments on: SET "NPM_CLI_JS=%~dp0\...\npm-cli.js" ... "%NODE_EXE%" "%NPM_CLI_JS%" %*.
  // It also sets NPM_PREFIX_JS, a helper that only prints the prefix, so the started one is chosen
  // (measured 2026-11-03 with Node 24.22.1 on the clean Windows guest, where the first .js won).
  const vars = Object.fromEntries([...text.matchAll(/SET "(\w+)=%~dp0\\([^"\r\n%]+\.(?:c|m)?js)"/gi)].map((m) => [m[1].toUpperCase(), m[2]]));
  const started = text.match(/"%(\w+)%"\s+%\*/);
  const rel = started && vars[started[1].toUpperCase()];
  return rel ? at(rel) : null;
}

export function runningAsSea() {
  try { return createRequire(import.meta.url)('node:sea').isSea(); } catch { return false; }
}

// How to start a file found on PATH without a shell. An executable starts as itself; an npm batch
// shim starts its target script under Node. Inside a single-executable build process.execPath is
// agenv itself, so Node is then taken from PATH, and with none there the shim stays an ambiguity.
export async function launchCommand(file, args, ctx = {}) {
  if (!/\.(cmd|bat)$/i.test(file)) return { executable: file, args };
  const target = await shimTarget(file).catch(() => null);
  if (!target) return { ambiguity: { kind: 'batch-shim', detail: file } };
  if (target.native) return { executable: target.native, args };
  let node = ctx.nodeExecutable;
  // npm's shims start the node.exe beside them when there is one, as Node's own npm.cmd does.
  const sibling = path.join(path.dirname(file), 'node.exe');
  if (!node && (await fs.stat(sibling).then((s) => s.isFile(), () => false))) node = sibling;
  if (!node && (ctx.isSea ?? runningAsSea())) {
    node = (await whichAll('node', { env: ctx.env ?? process.env, platform: ctx.platform ?? process.platform })).find((f) => !/\.(cmd|bat)$/i.test(f));
    if (!node) return { ambiguity: { kind: 'batch-shim', detail: file + ' needs Node to run ' + target + ', and none is on PATH' } };
  }
  return { executable: node ?? process.execPath, args: [target, ...args] };
}

// launcher(file, args, ctx) lets an adapter start a launcher file it knows better than the generic
// rules (VS Code's code.cmd runs Code.exe as Node); it returns { executable, args, env } or null.
export function commandAdapter({ id, commands, versionArgs = ['--version'], versionPattern = /(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/, parseVersion = null, launcher = null, capabilities = [], timeoutMs = 15_000 }) {
  return defineAdapter({
    id,
    capabilities,
    commands: [...commands],
    versionPattern,
    async detect(ctx) {
      const env = ctx.env ?? process.env;
      // Compared as real paths, since a home reached through a link (macOS /var -> /private/var)
      // would otherwise make the user's own tool look like a system one.
      const home = ctx.home ? await fs.realpath(ctx.home).catch(() => ctx.home) : null;
      const matches = [];
      for (const c of commands) matches.push(...(await whichAll(c, { env, platform: ctx.platform })));
      const observation = { id, installed: matches.length > 0, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] };
      if (!matches.length) { observation.executable = false; return observation; }
      const seen = new Set();
      for (const m of matches) {
        const real = await fs.realpath(m).catch(() => m);
        if (seen.has(real.toLowerCase())) continue;
        seen.add(real.toLowerCase());
        observation.candidates.push({ path: m, realPath: real, manager: classifyManager(real) });
      }
      if (observation.candidates.length > 1) observation.ambiguities.push({ kind: 'collision', detail: observation.candidates.map((c) => c.realPath) });
      const active = observation.candidates[0];
      const route = { path: active.path, realPath: active.realPath, manager: active.manager, architecture: null, ownership: null, version: null };
      observation.route = route;
      if (!route.manager) observation.ambiguities.push({ kind: 'unknown-manager', detail: route.realPath });
      route.ownership = home && route.realPath.toLowerCase().startsWith(home.toLowerCase() + path.sep) ? 'user' : 'system';
      try {
        await fs.access(route.realPath, ctx.platform === 'win32' ? constants.R_OK : constants.X_OK);
        route.architecture = architectureOf(await readHeader(route.realPath));
      } catch (e) {
        observation.executable = false;
        observation.ambiguities.push({ kind: 'inaccessible', detail: e.code ?? e.message });
        return observation;
      }
      const launch = (launcher && (await launcher(route.realPath, versionArgs, { ...ctx, env }))) || (await launchCommand(route.realPath, versionArgs, { ...ctx, env }));
      if (launch.ambiguity) { observation.ambiguities.push(launch.ambiguity); return observation; }
      const { executable, args } = launch;
      const r = await probe(env, (scratchEnv) => run({ executable, args, env: { ...scratchEnv, ...(launch.env ?? {}) }, timeoutMs, cwd: ctx.cwd }));
      observation.executable = r.status === 'satisfied';
      if (!observation.executable) observation.ambiguities.push({ kind: 'not-executable', detail: r.error ?? 'exit ' + r.exit });
      const text = r.stdout.text + '\n' + r.stderr.text;
      const m = text.match(versionPattern);
      route.version = !observation.executable ? null : parseVersion ? parseVersion(text) : m ? m[1] : null;
      return observation;
    },
  });
}
