// BrowserSkill on a machine the kit sets up: the command line at one pinned version from the project's own installer, its daemon as a
// per-user task that outlives the session that set it up, a desktop shortcut for the one step only the owner can do (the browser
// extension), and a read-back. The pinned version, installer address, port and names are written once, in manifest.json
// (machineKit.browserSkill); the steps are the PowerShell files in browserskill/, run on the machine over the same hop as a spec reading.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../runtime.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MARKER = '@@agenv-bsk ';
// Seconds the read-back waits for the daemon to answer after its task starts, one try a second: chosen, not measured; a daemon that
// needs longer than this on an idle machine is one the owner should look at.
const DAEMON_WAIT_TRIES = 20;

export function browserSkillKit() {
  return JSON.parse(readFileSync(path.join(HERE, '..', '..', 'manifest.json'), 'utf8')).machineKit.browserSkill;
}

const part = (name) => readFileSync(path.join(HERE, 'browserskill', name + '.ps1'), 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
const fill = (text, values) => Object.entries(values).reduce((acc, [token, value]) => acc.split('__' + token + '__').join(String(value)), text);

// The steps in the order they run. `needed` is false for a step whose failure leaves the machine usable (the shortcut).
export function browserSkillSteps(kit) {
  const values = { VERSION: kit.version, INSTALLER: kit.installerUrl, TASK: kit.taskName, PORT: kit.daemonPort, TRIES: DAEMON_WAIT_TRIES, STORE: kit.extensionStoreUrl, SHORTCUT: kit.shortcutName };
  return [
    { name: 'install', words: 'the command line at version ' + kit.version, needed: true },
    { name: 'daemon', words: 'the daemon as a task of this user', needed: true },
    { name: 'shortcut', words: 'a desktop shortcut to the extension page', needed: false },
    { name: 'check', words: 'the daemon answering with that version', needed: true },
  ].map((s) => ({ ...s, script: fill(part(s.name), values) }));
}

// What the owner does by hand, once per machine: the extension lives in the person's own Chrome profile, which the kit never touches.
export const ownerStep = (kit) => [
  'One step is yours, once on this computer: install the BrowserSkill extension in your own Chrome and switch its connection on.',
  '  Store page: ' + kit.extensionStoreUrl,
  '  The shortcut "' + kit.shortcutName + '" on its desktop opens that page; then press "Add to Chrome" and switch the connection on.',
  '  Then agenv machine browser-skill --host <name> again shows the browser as connected.',
];

// command(script) -> { executable, args } that runs a script in PowerShell on the machine (transport.powershellCommand).
export async function setUpBrowserSkill({ kit = browserSkillKit(), command, timeoutMs = 300_000 }) {
  const lines = [];
  let browsers = null;
  for (const s of browserSkillSteps(kit)) {
    const r = await run({ ...(await command(s.script)), timeoutMs });
    const said = r.stdout.text.split(/\r?\n/).filter((l) => l.startsWith(MARKER)).map((l) => l.slice(MARKER.length));
    if (r.exit !== 0 || r.error) {
      const why = (r.stdout.text + r.stderr.text).trim().split(/\r?\n/).pop()?.slice(0, 200) || r.error || 'exit ' + r.exit;
      if (s.needed) return { ok: false, browsers, lines: [...lines, 'Stopped at ' + s.words + ': ' + why] };
      lines.push('Skipped ' + s.words + ' (' + why + ').');
      continue;
    }
    lines.push('Done: ' + s.words + (said.length ? ' (' + said.join('; ') + ')' : '') + '.');
    if (s.name === 'check') browsers = JSON.parse(said.find((l) => l.startsWith('status '))?.slice(7) ?? '{}').browsers ?? null;
  }
  return { ok: true, browsers, lines };
}
