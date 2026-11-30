// agenv machine: attach another computer so it can take work. bootstrap writes the script that computer runs once, serve hands that
// script over on the local network for a bounded time and prints the one line to paste there. The operations live in src/machines/;
// this file reads the arguments, says in plain words what happened and what to do next, and keeps the state a later command needs.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { browserSkillKit, browserSkillSteps, ownerStep, setUpBrowserSkill } from '../machines/browserskill.mjs';
import { fetchHandback, HandbackRefusal } from '../machines/handback.mjs';
import { bootstrapScript } from '../machines/bootstrap-script.mjs';
import { startBootstrapServer } from '../machines/bootstrap-server.mjs';
import { detach } from '../machines/detach.mjs';
import { closeServePort, openServePort, serveRuleExists } from '../machines/firewall.mjs';
import { lanesCommand } from './machine-lanes.mjs';
import { upsertMachine } from '../machines/register.mjs';
import { readSpecs, registerRow, specsScript, specsWords } from '../machines/specs.mjs';
import { powershellCommand, sshProgram } from '../machines/transport.mjs';
import { lanCandidates, parseCidr, toCidr } from '../machines/subnet.mjs';
import { BundleError, defaultSkillsRoot, installBundle, packSkill, sshKeygenProgram } from '../../scripts/skill-bundle.mjs';
import { EXIT } from '../schema.mjs';
import { dataRootOf, UsageError } from './context.mjs';

const USAGE = [
  'usage: agenv machine bootstrap --key-file <public key file> [--also-allow <a.b.c.d/n>]... [--rule-name agenv-<name>]',
  '       agenv machine serve --key-file <public key file> [--minutes <n>] [--once] [--bind <address>] [--subnet <a.b.c.d/n>] [--port <n>] [--also-allow <a.b.c.d/n>]... [--open-firewall]',
  '       agenv machine detach',
  '       agenv machine lanes --host <ssh host | local> --runner-root <folder> --counts <1,3,6> [--lanes <n>] [--no-install] [--out <file>] <worktree> -- <command and arguments>',
  '       agenv machine specs --host <ssh host | local>',
  '       agenv machine browser-skill --host <ssh host | local> | --print',
  '       agenv machine fetch --host <ssh host | local> --from <the session clone on that machine> --branch <name> --sha <full commit id> [--repo <your repository>]',
  '       agenv machine register --host <ssh host | local> --id <name> [--place <text>] [--role <text>] [--reach <text>] [--state <text>] [--register <file>]',
  '       agenv machine skills pack <skill folder> --key-file <signing key> [--out <bundle file>]',
  '       agenv machine skills install <bundle file> <allowed signers file> [--root <skills folder>]',
].join('\n');
// How long the server stays up when no --minutes is given: chosen, not measured. Long enough to walk to the other computer and
// paste one line, short enough that a server forgotten overnight is gone by the time anyone could be bothered by it.
const SERVE_MINUTES = 60;

function scriptFor(values) {
  if (!values['key-file']) throw new UsageError('Name the public key the other computer should accept with --key-file <the .pub file>.\n' + USAGE);
  let text;
  try { text = readFileSync(path.resolve(values['key-file']), 'utf8'); } catch (e) { throw new UsageError('The key file ' + values['key-file'] + ' could not be read (' + (e.code ?? e.message) + ').'); }
  try { return bootstrapScript({ publicKey: text.length > 4096 ? '' : text, ruleName: values['rule-name'], alsoAllow: values['also-allow'] ?? [] }); } catch (e) { throw new UsageError(e.message); }
}

// Where to listen and which network may fetch: the first private network card unless --bind says another.
function pickNetwork(values) {
  const found = lanCandidates();
  if (values.subnet) {
    const subnet = parseCidr(values.subnet);
    if (!subnet) throw new UsageError('--subnet takes a network written as a.b.c.d/n, got ' + values.subnet);
    const host = values.bind ?? found[0]?.address;
    if (!host) throw new UsageError('No private network address was found on this machine. Name the address to listen on with --bind <address>.');
    return { host, subnet, others: [] };
  }
  if (values.bind) {
    const card = found.find((c) => c.address === values.bind);
    if (!card) throw new UsageError(values.bind + ' is not a private address of a network card on this machine. To use it anyway, name the network the other computer is on with --subnet <a.b.c.d/n>.');
    return { host: card.address, subnet: { address: card.address, netmask: card.netmask }, others: [] };
  }
  if (!found.length) throw new UsageError('No private network address was found on this machine, so there is no local network to serve. Connect to the network the other computer is on, or name one with --bind and --subnet.');
  const [first, ...others] = found;
  return { host: first.address, subnet: { address: first.address, netmask: first.netmask }, others: others.map((c) => c.address) };
}

function bootstrap(values) {
  return { status: 'satisfied', exitCode: EXIT.ok, lines: [scriptFor(values).trimEnd()] };
}

// Asks the machine for its specification: this one, or another over ssh.
async function reading(values, m) {
  const host = values.host;
  if (!host) throw new UsageError('Name the machine to read with --host <the ssh host name, or local for this machine>.\n' + USAGE);
  let ssh = null;
  if (host !== 'local') {
    try { ssh = await sshProgram(m.env); } catch (e) { throw new UsageError(e.message); }
  }
  try { return await readSpecs(await powershellCommand({ host, ssh, script: specsScript(), env: m.env })); } catch (e) { throw new UsageError(e.message, EXIT.failure); }
}

async function detachCommand(m) {
  const done = await detach({ stateFile: path.join(m.stateRoot, 'machine', 'serve.json') });
  return { status: done.ok ? 'satisfied' : 'failed', exitCode: done.ok ? EXIT.ok : EXIT.failure, lines: done.lines };
}

async function specs(values, m) {
  const found = await reading(values, m);
  return { status: 'satisfied', exitCode: EXIT.ok, specs: found, lines: [...specsWords(found), 'Nothing was written. To keep it in your register of machines: agenv machine register --host ' + values.host + ' --id <a short name for it>'] };
}

// The register is a private file: --register names it, otherwise it is secrets/machines.json in the profile folder.
function registerFile(values, m) {
  if (values.register) return path.resolve(values.register);
  try { return path.join(dataRootOf(values, m.env), 'secrets', 'machines.json'); } catch (e) { throw new UsageError('Say where the register of machines is with --register <file>, or name your profile folder with --data-root (' + e.message + ').'); }
}

async function register(values, m) {
  if (!values.id) throw new UsageError('Give the machine a short name in the register with --id <name>.\n' + USAGE);
  const file = registerFile(values, m);
  const found = await reading(values, m);
  const row = registerRow(found, { id: values.id, host: values.host, place: values.place, role: values.role, reach: values.reach, state: values.state });
  let done;
  try { done = upsertMachine(file, row); } catch (e) { throw new UsageError(e.message, EXIT.failure); }
  const words = {
    added: 'Added ' + values.id + ' to the register ' + file + ': ' + row.model + ', ' + row.memoryGB + ' GB memory. Nothing else in the file changed.',
    updated: 'Updated ' + values.id + ' in the register ' + file + ': ' + done.fields.join(', ') + ' changed. Nothing else in the file changed.',
    unchanged: values.id + ' is already in the register ' + file + ' with these values, so nothing was written.',
  };
  return { status: done.changed ? 'changed' : 'satisfied', exitCode: EXIT.ok, action: done.action, lines: [words[done.action]] };
}

// Sets BrowserSkill up on the machine (or, with --print, only shows the steps), then says which step is the owner's.
async function browserSkill(values, m) {
  const kit = browserSkillKit();
  if (values.print) return { status: 'satisfied', exitCode: EXIT.ok, lines: browserSkillSteps(kit).flatMap((s) => ['# ' + s.name + ': ' + s.words, s.script, '']).concat(ownerStep(kit)) };
  const host = values.host;
  if (!host) throw new UsageError('Name the machine with --host <the ssh host name, or local for this machine>, or show the steps with --print.\n' + USAGE);
  let ssh = null;
  if (host !== 'local') {
    try { ssh = await sshProgram(m.env); } catch (e) { throw new UsageError(e.message); }
  }
  const done = await setUpBrowserSkill({ kit, command: (script) => powershellCommand({ host, ssh, script, env: m.env }) });
  const next = done.ok && done.browsers === 0 ? ownerStep(kit) : done.ok ? ['A browser is connected, so BrowserSkill is ready on this computer.'] : [];
  return { status: done.ok ? 'satisfied' : 'failed', exitCode: done.ok ? EXIT.ok : EXIT.failure, lines: [...done.lines, ...next] };
}

// Brings a write session's branch home by the commit id it reported, into a ref of its own; nothing is checked out, merged or signed.
async function fetchCommand(values, m) {
  for (const k of ['host', 'from', 'branch', 'sha']) if (!values[k]) throw new UsageError('agenv machine fetch needs --' + k + '.\n' + USAGE);
  const repo = path.resolve(values.repo ?? '.');
  try {
    const got = await fetchHandback({ repo, host: values.host, from: values.from, branch: values.branch, sha: values.sha, env: m.env });
    return { status: 'changed', exitCode: EXIT.ok, ref: got.ref, sha: got.sha, lines: [
      'Fetched ' + got.count + (got.count === 1 ? ' commit' : ' commits') + ' of ' + values.branch + ' into ' + got.ref + ' at ' + got.sha.slice(0, 12) + '. Nothing was checked out, merged or signed.',
      'Read it with git log --stat HEAD..' + got.ref + ', then merge or cherry-pick it and sign it yourself.',
    ] };
  } catch (e) {
    if (!(e instanceof HandbackRefusal)) throw e;
    throw new UsageError(e.message, e.exitCode);
  }
}

async function serve(values, m) {
  const script = scriptFor(values);
  const minutes = values.minutes === undefined ? SERVE_MINUTES : Number(values.minutes);
  if (!(minutes > 0)) throw new UsageError('--minutes takes a number above 0, got ' + values.minutes);
  const port = values.port === undefined ? 0 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port takes a whole number from 0 to 65535, got ' + values.port);
  const { host, subnet, others } = pickNetwork(values);
  const dir = path.join(m.stateRoot, 'machine');
  mkdirSync(dir, { recursive: true });
  const stateFile = path.join(dir, 'serve.json');
  const logFile = path.join(dir, 'serve.log');
  let server;
  try {
    server = await startBootstrapServer({ body: script, host, port, subnets: [subnet], ttlMs: Math.round(minutes * 60_000), once: Boolean(values.once), log: (entry) => appendFileSync(logFile, JSON.stringify(entry) + '\n') });
  } catch (e) {
    throw new UsageError('The server could not start on ' + host + ':' + port + ' (' + (e.code ?? e.message) + '). Another program may be using that port; leave out --port to take a free one.', EXIT.failure);
  }
  const lines = [];
  const say = (text) => (m.live ? m.live(text + '\n') : lines.push(text));
  // The port is let through for this network only, and the rule is recorded so detach can remove it even if this process is killed.
  let rule = null;
  if (values['open-firewall']) {
    try { rule = (await openServePort({ port: server.port, remote: toCidr(subnet) })).name; } catch (e) {
      server.close('firewall');
      await server.done;
      rmSync(stateFile, { force: true });
      throw new UsageError('The firewall rule for port ' + server.port + ' could not be added (' + e.message + '). Run the command again from an elevated PowerShell, or leave out --open-firewall and allow the port yourself.', EXIT.failure);
    }
  }
  writeFileSync(stateFile, JSON.stringify({ pid: process.pid, host, port: server.port, token: server.token, firewallRule: rule, startedAt: new Date().toISOString(), endsAt: new Date(server.endsAt).toISOString() }, null, 2));
  m.signal?.addEventListener('abort', () => server.close('interrupted'), { once: true });
  say('Serving the setup script on ' + host + ':' + server.port + ' to this network only, until ' + new Date(server.endsAt).toLocaleTimeString() + ' (' + minutes + ' minutes).' + (others.length ? ' Other network addresses on this machine: ' + others.join(', ') + ' (choose one with --bind).' : ''));
  say('On the other computer, open PowerShell as Administrator and paste this one line:');
  say('  irm http://' + host + ':' + server.port + '/' + server.token + ' | iex');
  say(values.once ? 'The server closes by itself after the first computer fetches it.' : 'The server closes by itself when the time is up, or run agenv machine detach.');
  const end = await server.done;
  let ruleGone = true;
  if (rule) {
    try { await closeServePort(rule); ruleGone = !(await serveRuleExists(rule)); } catch { ruleGone = false; }
    say(ruleGone ? 'The firewall rule ' + rule + ' was removed.' : 'The firewall rule ' + rule + ' could not be removed; run agenv machine detach from an elevated PowerShell.');
  }
  if (ruleGone) rmSync(stateFile, { force: true });
  if (end.served > 0) {
    say('The script was fetched ' + end.served + (end.served === 1 ? ' time' : ' times') + ' and the server is closed; nothing of it is left running here.');
    return { status: 'satisfied', exitCode: EXIT.ok, served: end.served, lines };
  }
  say(end.reason === 'expired' ? 'No computer fetched the script in ' + minutes + ' minutes, so the server closed. Run the command again when the other computer is ready.' : 'The server was stopped before any computer fetched the script.');
  return { status: 'failed', exitCode: end.reason === 'interrupted' ? EXIT.cancelled : EXIT.failure, served: 0, lines };
}

// A runner holds no sign-in or key, so a private skill reaches it as a bundle the leader signs (pack, on the leader) and the runner
// checks against the leader's public key before anything lands in its skills folder (install, on the runner). scripts/skill-bundle.mjs
// owns both; this reads the arguments and says what happened.
async function skills(values, m, [verb, input, signers, ...extra]) {
  if (!['pack', 'install'].includes(verb) || !input || extra.length || (verb === 'pack' ? signers !== undefined : !signers)) throw new UsageError('agenv machine skills needs pack <skill folder> or install <bundle file> <allowed signers file>.\n' + USAGE);
  if ((values.root?.length ?? 0) > 1) throw new UsageError('--root names one skills folder for install, got ' + values.root.length + '.');
  let program;
  try { program = await sshKeygenProgram(m.env); } catch (e) { throw new UsageError(e.message, EXIT.failure); }
  try {
    if (verb === 'pack') {
      if (!values['key-file']) throw new UsageError('Name the key that signs the bundle with --key-file <private key, or its .pub when an agent holds it>.\n' + USAGE);
      const done = packSkill({ skillDir: input, keyFile: values['key-file'], out: values.out, keygen: program });
      return { status: 'changed', exitCode: EXIT.ok, bundle: done.out, files: done.files, lines: ['Packed ' + done.name + ' (' + done.files.length + ' files) into ' + done.out + ' and signed its manifest. On the runner: agenv machine skills install <that file> <allowed signers file holding this key>'] };
    }
    const done = installBundle({ bundle: input, allowedSigners: signers, skillsRoot: values.root?.[0] ?? defaultSkillsRoot(), keygen: program });
    return { status: 'changed', exitCode: EXIT.ok, target: done.target, files: done.files, lines: [(done.replaced ? 'Replaced ' : 'Installed ') + done.name + ' in ' + done.target + ': ' + done.files.length + ' files, signed by ' + done.principal + ' and each matching its hash.'] };
  } catch (e) {
    if (e instanceof BundleError) throw new UsageError(e.message, EXIT.failure);
    throw e;
  }
}

export async function machineCommand(values, m) {
  const [sub, ...extra] = m.args ?? [];
  if (sub === 'lanes') return lanesCommand(values, m, extra);
  if (sub === 'skills') return skills(values, m, extra);
  if (extra.length) throw new UsageError('unexpected argument: ' + extra[0] + '\n' + USAGE);
  if (sub === 'bootstrap') return bootstrap(values);
  if (sub === 'serve') return serve(values, m);
  if (sub === 'detach') return detachCommand(m);
  if (sub === 'specs') return specs(values, m);
  if (sub === 'register') return register(values, m);
  if (sub === 'fetch') return fetchCommand(values, m);
  if (sub === 'browser-skill') return browserSkill(values, m);
  throw new UsageError((sub ? 'unknown machine command: ' + sub : 'agenv machine needs a command') + '\n' + USAGE);
}
