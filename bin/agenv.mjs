#!/usr/bin/env node
// agenv: save and restore a whole agent and coding environment as one versioned .agenv
// repository. Every command reads the same roots, plans through the same engine and reports
// the same statuses and exit codes; nothing here needs a language model.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CLI as WIN_HOOKS_CLI, nodeFor } from '../adapters/win-hooks/adapter.mjs';
import { EXIT } from '../src/exit-codes.mjs';

const HELP = [
  "agenv - save and restore your agent and coding environment as one .agenv repository",
  "",
  "Usage: agenv <command> [options]",
  "",
  "Commands",
  "  init     Start a profile in --data-root, or list missing prerequisites when none is given",
  "  save     Show what would be saved from this machine; --approve <digest> writes it",
  "  load     Show what this machine lacks from the profile; --approve <digest> applies it",
  "  doctor   Report tools, orphaned installers, commit signing and pending saves; changes nothing",
  "  catalog  List the creator profiles agenv ships, with what each installs and asks for",
  "  adopt    Show what adopting a catalog profile would change; --approve <digest> applies it",
  "  follow   Check an adopted profile for a newer revision; changes need --approve unless compatible",
  "  contribute  Draft a redacted issue or pull request from a finding; --send with --approve sends it",
  "  ui       Open a local window for status, install, save and load (127.0.0.1 only)",
  "  desktop  Open the same window as agenv's own PC app instead of the browser; closing it stops it",
  "  run      Run a command at your commit on another machine, in a free lane there, and keep a receipt",
  "  ignored  Keep ignored ledgers, evidence and notes in your private profile, and put them back on another machine",
  "  machine  Attach another computer so it can take work: bootstrap writes its setup script, serve hands it over on this network",
  "  win-hooks  Repair Windows plugin hooks: patch, status, heal [claude|codex], or install-watch",
  "",
  "Options",
  "  --data-root <dir>     The profile checkout (default: AGENV_DATA_ROOT)",
  "  --state-root <dir>    Where agenv keeps this machine's journal and rollback copies",
  "  --approve <digest>    Approve the exact preview or plan printed by the previous run",
  "  --jobs <1-16>         How many independent changes load may run at once (default 1)",
  "  --select <ids>        init and save: tools to record in the profile, comma separated",
  "  --role <roles>        init: suggest a tool per role for this platform (terminal, session)",
  "  --gaps                doctor: inspect every known tool, not only the profile's",
  "  --profile <id>        adopt and follow: the catalog profile",
  "  --policy <p>          follow: review (default) or compatible-auto, which never approves new permissions",
  "  --keep <resource>     follow: keep that resource (e.g. config:codex/settings) yours across updates",
  "  --stop                follow: stop following; no later revision is applied",
  "  --adapter, --os, --operation, --kind, --receipt, --summary, --revision, --send, --withdraw, --head",
  "                        contribute: the finding, its evidence and the draft to send or withdraw",
  "  --readiness           doctor: ask the selected agent CLIs for sign-in and sandbox state",
  "  --no-open             ui: print the address instead of opening the default browser",
  "  --host, --runner-root, --lanes, --repo, --commit, --holder, --install, --no-install, --timeout, --wait, --system-temp, --show",
  "                        run: the machine and folder to run on (--host local uses a folder here), then `-- <command>`",
  "  --queue, --fleet, --watch, --shadow, --skip, --hold, --release, --retry, --only, --place, --cap, --effort",
  "                        run: start queued agent sessions on your runners whenever a slot is free (settings in --fleet)",
  "  --session, --runner, --prompt, --write, --model, --minutes, --branch, --inputs, --sessions, --fetch, --also",
  "                        run: start one runner session by hand, show the sessions, bring one home",
  "  --routes              run: keep the relays and runner tunnels the fleet settings name, until stopped",
  "  --key-file, --also-allow, --rule-name, --minutes, --once, --bind, --subnet, --port",
  "                        machine: the public key to accept, and how long and where to serve the setup script",
  "  --root, --class, --classes, --restore",
  "                        ignored: the folders that hold your repositories, your own classes file, and putting copies back",
  "  --host, --id, --place, --role, --reach, --state, --register",
  "                        machine specs and register: the computer to read and the row to keep for it in your register of machines",
  "  --from, --branch, --sha  machine fetch: a write session's clone, its branch and the full commit id it reported (--repo: yours)",
  "  --print               machine browser-skill: show the steps without running them",
  "  --create              save: make the snapshot repository snapshotDefaults names when it is missing",
  "  --include-secrets     save and load: include secrets/ entries (off by default)",
  "  --json                Print one JSON object instead of text",
  "  -h, --help            Show this help",
  "  --version             Print the agenv version",
  "",
  "Exit codes: 0 done or nothing to do, 2 invalid input, 3 your approval is needed,",
  "4 something changed since the plan, 5 a step failed, 130 cancelled.",
].join('\n');


// Marketplace caches do not install npm dependencies. Load a profile command
// only after selecting it so win-hooks can run directly from that cache.
const COMMANDS = new Map(Object.entries({
  init: () => import('../src/commands/init.mjs').then((m) => m.init),
  save: () => import('../src/commands/save.mjs').then((m) => m.save),
  load: () => import('../src/commands/load.mjs').then((m) => m.load),
  doctor: () => import('../src/commands/doctor.mjs').then((m) => m.doctor),
  catalog: () => import('../src/commands/catalog.mjs').then((m) => m.catalog),
  adopt: () => import('../src/commands/adopt.mjs').then((m) => m.adopt),
  follow: () => import('../src/commands/adopt.mjs').then((m) => m.follow),
  contribute: () => import('../src/commands/contribute.mjs').then((m) => m.contribute),
  ui: () => import('../src/ui/command.mjs').then((m) => m.ui),
  desktop: () => import('../src/commands/desktop.mjs').then((m) => m.desktop),
  run: () => import('../src/commands/run.mjs').then((m) => m.runCommand),
  machine: () => import('../src/commands/machine.mjs').then((m) => m.machineCommand),
  ignored: () => import('../src/commands/ignored.mjs').then((m) => m.ignoredCommand),
}));
// Commands whose words after the command name are their own arguments (agenv run <worktree> -- <command>).
const TAKES_ARGUMENTS = new Set(['run', 'machine']);
const RUN_OPTIONS = { host: { type: 'string' }, 'runner-root': { type: 'string' }, lanes: { type: 'string' }, repo: { type: 'string' }, commit: { type: 'string' }, holder: { type: 'string' }, install: { type: 'string', multiple: true }, 'no-install': { type: 'boolean' }, timeout: { type: 'string' }, wait: { type: 'string' }, 'system-temp': { type: 'boolean' }, show: { type: 'boolean' }, queue: { type: 'string' }, fleet: { type: 'string' }, watch: { type: 'boolean' }, shadow: { type: 'boolean' }, skip: { type: 'string' }, hold: { type: 'string' }, release: { type: 'string' }, retry: { type: 'string' }, only: { type: 'string' }, cap: { type: 'string' }, effort: { type: 'string' }, session: { type: 'string' }, runner: { type: 'string' }, prompt: { type: 'string' }, write: { type: 'boolean' }, model: { type: 'string' }, inputs: { type: 'string' }, sessions: { type: 'boolean' }, fetch: { type: 'string' }, also: { type: 'string', multiple: true }, routes: { type: 'boolean' } };
const MACHINE_OPTIONS = { 'key-file': { type: 'string' }, 'also-allow': { type: 'string', multiple: true }, 'rule-name': { type: 'string' }, minutes: { type: 'string' }, once: { type: 'boolean' }, bind: { type: 'string' }, subnet: { type: 'string' }, port: { type: 'string' }, id: { type: 'string' }, place: { type: 'string' }, reach: { type: 'string' }, state: { type: 'string' }, register: { type: 'string' }, 'open-firewall': { type: 'boolean' }, print: { type: 'boolean' }, from: { type: 'string' }, branch: { type: 'string' }, sha: { type: 'string' }, root: { type: 'string', multiple: true }, classes: { type: 'string' }, class: { type: 'string' }, restore: { type: 'boolean' }, counts: { type: 'string' }, out: { type: 'string' } };
const OPTIONS = { 'data-root': { type: 'string' }, 'state-root': { type: 'string' }, approve: { type: 'string' }, jobs: { type: 'string' }, select: { type: 'string' }, role: { type: 'string' }, gaps: { type: 'boolean' }, readiness: { type: 'boolean' }, profile: { type: 'string' }, policy: { type: 'string' }, keep: { type: 'string' }, stop: { type: 'boolean' }, create: { type: 'boolean' }, adapter: { type: 'string' }, os: { type: 'string' }, operation: { type: 'string' }, kind: { type: 'string' }, receipt: { type: 'string', multiple: true }, summary: { type: 'string' }, revision: { type: 'string' }, send: { type: 'string' }, withdraw: { type: 'string' }, head: { type: 'string' }, 'no-open': { type: 'boolean' }, 'include-secrets': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean' } };

// Commands that wait for Ctrl+C themselves to stop a server (ui, desktop) keep their own handling.
const STOPS_ITSELF = new Set(['ui', 'desktop']);

// agenv win-hooks hands the CLI this package ships every word and flag after its name and answers
// with its exit code, so a repair from a terminal needs no second package.
async function winHooks(args, env) {
  const node = await nodeFor(env);
  if (!node) return { exitCode: EXIT.failure, text: 'agenv win-hooks: no Node on PATH to start ' + WIN_HOOKS_CLI };
  if (args.length === 1 && args[0] === 'install-watch') {
    const { installWatch } = await import('../src/commands/win-hooks-watch.mjs');
    return installWatch(node);
  }
  const r = spawnSync(node, [WIN_HOOKS_CLI, ...args], { env, stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true });
  if (r.error) return { exitCode: EXIT.failure, text: 'agenv win-hooks: ' + r.error.message };
  return { exitCode: r.status ?? EXIT.failure, text: r.stdout.replace(/\r?\n$/, '') };
}

// Ctrl+C or SIGTERM cancels through the executor: the running step finishes, nothing new starts,
// its locks are released in the executor's finally, and the command then exits 130. A second
// interrupt exits at once; proper-lockfile removes the locks it holds as the process exits.
function cancelOnInterrupt(controller) {
  let count = 0;
  const onSignal = () => {
    if (++count > 1) process.exit(EXIT.cancelled);
    controller.abort();
    process.stderr.write('agenv: cancelling; the running step finishes and nothing new starts (interrupt again to stop at once)\n');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return () => { process.off('SIGINT', onSignal); process.off('SIGTERM', onSignal); };
}

export async function main(argv, env = process.env, { interrupts = false } = {}) {
  // win-hooks reads its own words and flags, so they reach its CLI unparsed.
  if (argv[0] === 'win-hooks') return winHooks(argv.slice(1), env);
  let parsed;
  try { parsed = parseArgs({ args: argv, options: { ...OPTIONS, ...RUN_OPTIONS, ...MACHINE_OPTIONS }, allowPositionals: true, strict: true }); }
  catch (e) { return { exitCode: EXIT.invalidInput, text: e.message + '\n\n' + HELP }; }
  const { values, positionals } = parsed;
  // The version is the published package's, read only when asked so no other command depends on the file.
  if (values.version) return { exitCode: EXIT.ok, text: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version };
  if (values.help || positionals.length === 0) return { exitCode: values.help ? EXIT.ok : EXIT.invalidInput, text: HELP };
  const [name, ...rest] = positionals;
  const resolveCommand = COMMANDS.get(name);
  if (!resolveCommand || (rest.length && !TAKES_ARGUMENTS.has(name))) return { exitCode: EXIT.invalidInput, text: (resolveCommand ? 'unexpected argument: ' + rest[0] : 'unknown command: ' + name) + '\n\n' + HELP };
  const [command, { machine, UsageError }] = await Promise.all([resolveCommand(), import('../src/commands/context.mjs')]);
  const controller = new AbortController();
  const release = interrupts && !STOPS_ITSELF.has(name) ? cancelOnInterrupt(controller) : () => {};
  let out;
  // A real terminal run reports each load step on stderr as it happens; stdout keeps the one answer.
  const progress = interrupts ? (line) => process.stderr.write('agenv: ' + line + '\n') : null;
  // A command that runs for a long time may write its output as it arrives; a --json run keeps stdout for the one answer.
  const live = interrupts && !values.json ? (chunk) => process.stdout.write(chunk) : null;
  try { out = await command(values, { ...machine(values, env), args: rest, live, signal: controller.signal, progress }); }
  catch (e) {
    if (!(e instanceof UsageError) && e.exitCode === undefined) throw e;
    out = { status: 'failed', exitCode: e.exitCode ?? EXIT.invalidInput, error: e.message, lines: [e.message] };
  }
  finally { release(); }
  if (controller.signal.aborted) out = { ...out, status: 'cancelled', exitCode: EXIT.cancelled, lines: [...out.lines, 'cancelled: nothing was started after the interrupt'] };
  const { lines, ...rest2 } = out;
  return { exitCode: out.exitCode, text: values.json ? JSON.stringify({ command: name, ...rest2 }, null, 2) : lines.join('\n') };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { exitCode, text } = await main(process.argv.slice(2), process.env, { interrupts: true });
  // The process ends once its answer is written: a step that outlived its deadline may still hold a
  // handle, and it must not keep a finished command running.
  (exitCode === EXIT.invalidInput ? process.stderr : process.stdout).write(text ? text + '\n' : '', () => process.exit(exitCode));
}
