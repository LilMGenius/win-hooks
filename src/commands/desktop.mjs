// agenv desktop: the same loopback UI as agenv ui, shown in agenv's own window (desktop/, a Tauri
// v2 shell) instead of the default browser. The engine and its server stay in this process; the
// window program gets the page address, with the per-launch secret in its fragment, on stdin, and
// stdin stays open while the server runs. When the window closes the program exits and the server
// is closed, so nothing listens afterwards.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { EXIT } from '../schema.mjs';
import { APPLICATION_ROOT } from './context.mjs';
import { createEngine } from '../ui/engine.mjs';
import { startUiServer } from '../ui/server.mjs';
import { DIST } from '../ui/command.mjs';

const NAME = process.platform === 'win32' ? 'agenv-desktop.exe' : 'agenv-desktop';

// Where the window program is: AGENV_DESKTOP_SHELL, else beside the agenv binary (an installed or
// candidate copy), else the checkout's own release build.
export function shellCandidates(env = process.env, execPath = process.execPath) {
  if (env.AGENV_DESKTOP_SHELL) return [env.AGENV_DESKTOP_SHELL];
  return [path.join(path.dirname(execPath), NAME), path.join(APPLICATION_ROOT, 'desktop', 'target', 'release', NAME)];
}

// It prints where it serves (never the secret) when it starts and when the window has loaded, so a
// person or a supervisor can see it is up and check afterwards that nothing listens there.
export async function desktop(values, m, { shell = null, stop = null, out = process.stdout } = {}) {
  const [exe, ...args] = shell ?? [shellCandidates(m.env).find((p) => existsSync(p)) ?? null];
  if (!exe) return { status: 'failed', exitCode: EXIT.failure, lines: ['the agenv window program is not installed; looked for ' + shellCandidates(m.env).join(', ') + '. agenv ui opens the same page in your browser'] };
  if (!existsSync(path.join(DIST, 'index.html'))) return { status: 'failed', exitCode: EXIT.failure, lines: ['the UI build is missing at ' + DIST] };
  const server = await startUiServer({ engine: createEngine(values, m), distDir: DIST, logDir: path.join(m.stateRoot, 'logs', 'ui') });
  const where = '127.0.0.1:' + server.port;
  out.write('agenv desktop is serving ' + where + '\n');
  let ready = false;
  let readyMs = null;
  let exit;
  try {
    const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: false, env: m.env });
    const ended = new Promise((resolve) => { child.once('exit', (code, signal) => resolve({ code, signal })); child.once('error', (e) => resolve({ code: null, error: e.message })); });
    child.stdin.on('error', () => {});
    child.stdin.write(server.url + '\n');
    createInterface({ input: child.stdout }).on('line', (line) => {
      // The shell's stdout carries one JSON status line among its own log output; other lines are not ours.
      let j = null;
      try { j = JSON.parse(line); } catch { return; }
      if (j?.ready && !ready) { ready = true; readyMs = j.ms ?? null; out.write('the agenv window is open (' + readyMs + ' ms); close it to stop\n'); }
    });
    const stopped = stop ?? new Promise((resolve) => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    exit = await Promise.race([ended, stopped.then(() => { child.stdin.end(); return ended; })]);
  } finally {
    await server.close();
  }
  if (exit.error) return { status: 'failed', exitCode: EXIT.failure, ready, lines: ['the agenv window could not start: ' + exit.error] };
  const ok = exit.code === 0;
  return { status: ok ? 'satisfied' : 'failed', exitCode: ok ? EXIT.ok : EXIT.failure, ready, readyMs, served: where, lines: [ok ? 'the agenv window closed; the server on ' + where + ' stopped' : 'the agenv window exited with ' + (exit.code ?? exit.signal) + '; the server on ' + where + ' stopped'] };
}
