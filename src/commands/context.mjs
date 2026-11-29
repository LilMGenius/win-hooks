// What every command shares: the roots it acts on, the machine facts it needs and one shape for
// what it reports, so init, save, load and doctor give the same statuses, exit codes and errors.
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultStateRoot } from '../collect.mjs';
import { openJournal } from '../journal.mjs';
import { selectDataRoot } from '../runtime.mjs';
import { EXIT, validate } from '../schema.mjs';

export const APPLICATION_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export class UsageError extends Error {
  constructor(message, exitCode = EXIT.invalidInput) { super(message); this.exitCode = exitCode; }
}

export function machine(values, env = process.env) {
  const home = os.homedir();
  const stateRoot = path.resolve(values['state-root'] ?? defaultStateRoot(env));
  // The journal is opened, and its directory created, only by a command that writes.
  let journal = null;
  // AGENV_CATALOG_ROOT points catalog, adopt, follow and the window at another catalog (a test's
  // disposable one); unset, the catalog the package ships is used.
  const catalogRoot = env.AGENV_CATALOG_ROOT ? path.resolve(env.AGENV_CATALOG_ROOT) : undefined;
  // Where adapters that own their install (cli-proxy-api's versioned releases) put it, per user.
  const installRoot = path.resolve(env.AGENV_INSTALL_ROOT ?? (process.platform === 'win32' && env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'agenv', 'tools') : path.join(home, '.local', 'share', 'agenv', 'tools')));
  return { home, stateRoot, catalogRoot, installRoot, platform: process.platform, arch: process.arch, env, journal: () => (journal ??= openJournal({ stateRoot, home })) };
}

// The folder a command's profile lives in: --data-root, else AGENV_DATA_ROOT, as a usage error naming what is wrong.
export function dataRootOf(values, env = process.env) {
  try { return selectDataRoot({ flag: values['data-root'] ? path.resolve(values['data-root']) : undefined, env }); } catch (e) { throw new UsageError(e.message); }
}

// An install step is a program and its arguments, never shell text: 'npm ci --ignore-scripts' becomes ['npm', 'ci', '--ignore-scripts'].
// null means no install at all (--no-install), undefined the machine's own default for the repository.
export function installStepsOf(values) {
  if (values['no-install']) return null;
  return values.install?.length ? values.install.map((text) => text.trim().split(/\s+/).filter(Boolean)) : undefined;
}

// The data root's manifest.json is checked against schemas/profile-manifest.schema.json before any
// command acts on it, so a path, id or entry load and save would use unchecked is refused with the
// manifest's path and the failing field.
export function profileRoot(values, env = process.env) {
  let dataRoot;
  let profile;
  const file = () => path.join(dataRoot, 'manifest.json');
  try {
    dataRoot = selectDataRoot({ flag: values['data-root'] ? path.resolve(values['data-root']) : undefined, env });
    profile = JSON.parse(readFileSync(file(), 'utf8'));
  } catch (e) {
    throw new UsageError(dataRoot ? file() + ': ' + e.message : e.message);
  }
  const { ok, errors } = validate('profile-manifest', profile);
  if (!ok) throw new UsageError(file() + ' is not a valid profile manifest: ' + errors.map((x) => (x.path || '/') + ' ' + x.message).join('; '));
  return { dataRoot, profile };
}

// The cli-proxy-api home a profile declares, needed to expand {CLI_PROXY_API_HOME} in its paths.
// The command that approves a preview: the same command with every flag that shaped the preview,
// then --approve and its digest, as an argument list and as one line a person can paste. A
// preview made with --data-root or --include-secrets has a different digest without them, so a
// hint that dropped them would name a run that refuses its own approval.
export function approveCommand(command, values, flags, digest) {
  const argv = ['agenv', command];
  for (const f of flags) {
    if (values[f] === true) argv.push('--' + f);
    else if (typeof values[f] === 'string') argv.push('--' + f, f.endsWith('root') ? path.resolve(values[f]) : values[f]);
  }
  argv.push('--approve', digest);
  return { argv, line: argv.map((a) => (/[\s"']/.test(a) ? '"' + a.replaceAll('"', '\\"') + '"' : a)).join(' ') };
}

export function cliProxyApiHome(profile, home, platform) {
  const env = profile.env ?? {};
  const value = platform !== 'win32' && env.CLI_PROXY_API_HOME_POSIX ? env.CLI_PROXY_API_HOME_POSIX : env.CLI_PROXY_API_HOME;
  return value ? value.replaceAll('{HOME}', home) : undefined;
}

export function jobs(values) {
  if (values.jobs === undefined) return 1;
  const n = Number(values.jobs);
  if (!Number.isInteger(n) || n < 1 || n > 16) throw new UsageError('--jobs takes a whole number from 1 to 16');
  return n;
}
