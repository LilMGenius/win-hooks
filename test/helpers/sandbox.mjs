// The shape of a sandboxed run that leaked onto the real PATH (measured 2026-11-09, a blind gauntlet
// under %TEMP%): HOME, USERPROFILE, LOCALAPPDATA, TEMP and TMP all name a fake home inside the real
// temp folder, so os.homedir() and os.tmpdir() answer for the fake home while the registry stays
// this user's. Restores every variable and removes the fake home after the test.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const NAMES = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR'];

export function sandboxHome(t, extra = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agenv-sandbox-'));
  const tmp = path.join(home, 'AppData', 'Local', 'Temp');
  mkdirSync(tmp, { recursive: true });
  const saved = Object.fromEntries([...NAMES, ...Object.keys(extra)].map((k) => [k, process.env[k]]));
  Object.assign(process.env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: path.join(home, 'AppData', 'Local'), TEMP: tmp, TMP: tmp, TMPDIR: tmp, ...extra });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}
