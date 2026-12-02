// Whether a run acts for the person whose registry hive and PATH this process would write. HOME,
// USERPROFILE, TEMP and TMP are a caller's to set, and a sandbox sets all of them to a fake home
// inside the real temp folder, so os.homedir() and os.tmpdir() answer for the fake home while the
// registry stays the person's (measured 2026-11-09: a blind gauntlet's agenv load put its fake
// home's .local\bin first on the real user PATH). os.userInfo().homedir reads the profile of the
// process token on Windows and the passwd entry on POSIX, and ignores all four.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The name the file system gives a path; one that does not exist yet is named through its deepest existing parent, so an 8.3 alias
// above it (a Windows TEMP like RUNNER~1) still resolves to its long name.
const nativeName = (typed) => {
  const rest = [];
  let at = typed;
  while (!existsSync(at)) {
    const parent = path.dirname(at);
    if (parent === at) return typed;
    rest.unshift(path.basename(at));
    at = parent;
  }
  return path.join(realpathSync.native(at), ...rest);
};

// A path as typed and as the file system names it (an 8.3 alias and its long name are one folder).
const forms = (p) => {
  const typed = path.resolve(p);
  return [...new Set([typed, nativeName(typed)].map((x) => x.replace(/[\\/]+$/, '').toLowerCase()))];
};
const within = (dir, root) => forms(root).some((r) => forms(dir).some((d) => d === r || d.startsWith(r + path.sep)));

export const realHome = () => os.userInfo().homedir;

export const isOwnHome = (home) => Boolean(home) && forms(home).some((h) => forms(realHome()).includes(h));

// TEMP and TMP as HKCU\Environment stores them, expanded against the token's profile; reg.exe
// prints each value as "    NAME    REG_TYPE    value".
function registryTemp(home) {
  const reg = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe');
  const out = execFileSync(reg, ['query', 'HKCU\\Environment'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
  const vars = { USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming') };
  return out.split(/\r?\n/).map((l) => l.match(/^\s+(?:TEMP|TMP)\s+REG_\w+\s+(.+)$/i)?.[1].trim()).filter(Boolean)
    .map((v) => v.replace(/%([^%]+)%/g, (m, k) => vars[k.toUpperCase()] ?? process.env[k] ?? m));
}

// The temp folders a PATH entry must never sit in: this process's, and on Windows the profile's own
// AppData\Local\Temp and the registry's TEMP and TMP, which no environment variable can move.
export function tempRoots() {
  if (process.platform !== 'win32') return [os.tmpdir()];
  const home = realHome();
  return [os.tmpdir(), path.join(home, 'AppData', 'Local', 'Temp'), path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Temp'), ...registryTemp(home)];
}

export const underTemp = (dir) => tempRoots().some((root) => within(dir, root));
