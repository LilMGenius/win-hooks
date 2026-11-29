// agenv machine: attach another computer so it can take work. bootstrap writes the script that computer runs once, serve hands that
// script over on the local network for a bounded time and prints the one line to paste there. The operations live in src/machines/;
// this file reads the arguments, says in plain words what happened and what to do next, and keeps the state a later command needs.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bootstrapScript } from '../machines/bootstrap-script.mjs';
import { startBootstrapServer } from '../machines/bootstrap-server.mjs';
import { lanCandidates, parseCidr } from '../machines/subnet.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

const USAGE = [
  'usage: agenv machine bootstrap --key-file <public key file> [--also-allow <a.b.c.d/n>]... [--rule-name agenv-<name>]',
  '       agenv machine serve --key-file <public key file> [--minutes <n>] [--once] [--bind <address>] [--subnet <a.b.c.d/n>] [--port <n>] [--also-allow <a.b.c.d/n>]...',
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
  writeFileSync(stateFile, JSON.stringify({ pid: process.pid, host, port: server.port, token: server.token, startedAt: new Date().toISOString(), endsAt: new Date(server.endsAt).toISOString() }, null, 2));
  m.signal?.addEventListener('abort', () => server.close('interrupted'), { once: true });
  say('Serving the setup script on ' + host + ':' + server.port + ' to this network only, until ' + new Date(server.endsAt).toLocaleTimeString() + ' (' + minutes + ' minutes).' + (others.length ? ' Other network addresses on this machine: ' + others.join(', ') + ' (choose one with --bind).' : ''));
  say('On the other computer, open PowerShell as Administrator and paste this one line:');
  say('  irm http://' + host + ':' + server.port + '/' + server.token + ' | iex');
  say(values.once ? 'The server closes by itself after the first computer fetches it.' : 'The server closes by itself when the time is up, or run agenv machine detach.');
  const end = await server.done;
  rmSync(stateFile, { force: true });
  if (end.served > 0) {
    say('The script was fetched ' + end.served + (end.served === 1 ? ' time' : ' times') + ' and the server is closed; nothing of it is left running here.');
    return { status: 'satisfied', exitCode: EXIT.ok, served: end.served, lines };
  }
  say(end.reason === 'expired' ? 'No computer fetched the script in ' + minutes + ' minutes, so the server closed. Run the command again when the other computer is ready.' : 'The server was stopped before any computer fetched the script.');
  return { status: 'failed', exitCode: end.reason === 'interrupted' ? EXIT.cancelled : EXIT.failure, served: 0, lines };
}

export async function machineCommand(values, m) {
  const [sub, ...extra] = m.args ?? [];
  if (extra.length) throw new UsageError('unexpected argument: ' + extra[0] + '\n' + USAGE);
  if (sub === 'bootstrap') return bootstrap(values);
  if (sub === 'serve') return serve(values, m);
  throw new UsageError((sub ? 'unknown machine command: ' + sub : 'agenv machine needs a command') + '\n' + USAGE);
}
