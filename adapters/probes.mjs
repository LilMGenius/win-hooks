// How a detection probe reports what it could not observe. Only a missing file reads as absent; any
// other read error (a directory in its place, no permission) propagates with its cause. An OS query
// that timed out or failed to start is a detection failure, which inventory records with its cause,
// so load never plans an install over a copy that is there and follow never skips its edit check.
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LifecycleError } from '../src/lifecycle.mjs';

// Whether the OS's own probe program (powershell.exe, wsl.exe) is a file on this machine. Where it is
// not (a Windows platform simulated on Linux, where its path is not even absolute, or a stripped
// image), the OS cannot hold what it would report, so the tool is absent without starting anything.
export const probeExists = (file) => path.isAbsolute(file) && existsSync(file);

// The context a Windows PowerShell probe runs in. When the home ctx.env names has no
// AppData\Local (a disposable home), Windows reports no local application data folder and
// PowerShell writes Microsoft\Windows\PowerShell\ModuleAnalysisCache relative to its working
// folder, which left that folder in the product root after verify runs; so every probe starts in
// a folder of its own under the temp directory, and whatever PowerShell writes beside itself lands there.
export function powershellProbe(ctx) {
  const cwd = path.join(os.tmpdir(), 'agenv-powershell');
  mkdirSync(cwd, { recursive: true });
  return { ...ctx, cwd };
}

export function readIfPresent(read, absent = null) {
  try { return read(); } catch (e) { if (e.code === 'ENOENT') return absent; throw e; }
}

export function probeFailed(what, r) {
  const why = r?.timedOut ? 'timed out' : r?.error ?? 'exited ' + r?.exit;
  return new LifecycleError('probe-failed', what + ' did not answer (' + why + '), so whether it is installed is unknown');
}
