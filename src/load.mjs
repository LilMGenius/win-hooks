// Loading a saved profile onto a machine, changing only what differs. planLoad computes, for each
// selected file, the bytes the profile wants on this machine (home tokens expanded) and compares
// them with what is there; only differing files become actions, each planned against the file's
// current digest. Tools the profile names that the inventory does not find become install
// actions, which run only once an adapter for them exists. applyLoad needs the plan digest as
// approval and runs the plan through the executor with owned writes, so each change has a
// rollback copy, a file that moved after planning is a conflict, and a second load of the same
// profile has nothing to do. Credentials are never written unless explicitly included, and the
// machine's own identity and local state are never touched (found by a downstream project).
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from './canonical.mjs';
import { execute } from './executor.mjs';
import { compilePlan } from './planner.mjs';
import { fromPortable, TEXT_EXTENSIONS } from './portable.mjs';
import { keepPaths, putPaths, readProfileFiles, sameAt, sameWithAppWrites } from './profiles/files.mjs';
import { fileDigest, ownedWrite } from './rollback.mjs';
import { expandTokens } from './runtime.mjs';

export class LoadError extends Error {
  constructor(code, message) { super(message); this.code = code; this.exitCode = 2; }
}

const within = (root, target) => {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function listTree(root, rel = '') {
  const out = [];
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listTree(root, r));
    else if (e.isFile()) out.push(r);
  }
  return out.sort();
}

function wanted({ dataRoot, profile, home, platform, includeSecrets }) {
  const out = [];
  const add = (repo, live, rewrite, omit, only) => {
    const src = path.join(dataRoot, repo);
    if (!existsSync(src)) return;
    const raw = readFileSync(src);
    out.push({ repo, live, omit, only, bytes: rewrite ? Buffer.from(fromPortable(raw.toString('utf8'), home)) : raw });
  };
  for (const f of profile.files ?? []) {
    if (f.windowsOnly && platform !== 'win32') continue;
    if (f.repo.startsWith('secrets/') && !includeSecrets) continue;
    add(f.repo, f.live, Boolean(f.rewritePaths), f.omit, f.only);
  }
  for (const d of profile.dirs ?? []) {
    if (d.repo.startsWith('secrets/') && !includeSecrets) continue;
    if (!existsSync(path.join(dataRoot, d.repo))) continue;
    for (const rel of listTree(path.join(dataRoot, d.repo))) {
      const posix = rel.split(path.sep).join('/');
      add(path.posix.join(d.repo, posix), d.live.replace(/\/$/, '') + '/' + posix, TEXT_EXTENSIONS.has(path.extname(rel).toLowerCase()));
    }
  }
  return out;
}

// toolPlan is what planTools (src/lifecycle.mjs) found the profile's tools need; without it a
// tool the inventory does not find becomes a plain install action for its adapter.
// lists is what planLists (src/lists.mjs) found missing from the profile's manifest lists; each
// entry runs after every tool action of this load, since a tool it installs may bring the program
// that owns the list (npm with node, claude with claude-code).
export function planLoad({ dataRoot, profile, home, platform = process.platform, arch = process.arch, cliProxyApiHome, includeSecrets = false, inventory = null, toolPlan = null, support, profileRevision = null, overrides = [], signing = null, lists = [], autostart = { desired: [], observed: {} } }) {
  const os = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform];
  const expand = (live) => expandTokens(live, { home, cliProxyApiHome, windows: platform === 'win32' });
  const files = new Map();
  const desired = [];
  const observed = {};
  // Settings are written after the software of the same load: every file action runs after every
  // tool action ends (soft, so a failed install never stops its settings), and a file whose owning
  // tool installs or updates in this load is not drift-checked, since that installer may write it
  // first (measured 2026-11-04: opencodex's install rewrote ~/.codex/opencodex.config.toml).
  const toolActs = (toolPlan ?? []).filter((t) => t.operation && t.operation !== 'configure');
  const softAfterTools = toolActs.map((t) => 'tool:' + t.id);
  const installing = new Set(toolActs.map((t) => t.id));
  const table = readProfileFiles();
  // A settings file is written after the list actions of the tool that owns it as well (measured
  // 2026-11-06: claude plugin install rewrote ~/.claude/settings.json after the load had written it).
  // And after every vendor installer the load runs through winget or Chocolatey, since one may write into
  // another app's settings (measured 2026-11-06: Miniconda3 added its prompts to Windows Terminal's).
  const installers = lists.filter((l) => ['packageLists.wingetPackages', 'packageLists.chocoPackages'].includes(l.inputs?.list)).map((l) => l.id);
  const ownLists = (repo) => { const o = ownerOf(repo); return [...installers, ...(o ? lists.filter((l) => l.owner === o).map((l) => l.id) : [])]; };
  const ownerOf = (repo) => Object.entries(table).find(([, v]) => [...v.files, ...v.dirs].some((e) => repo === e.repo || repo.startsWith(e.repo.replace(/\/$/, '') + '/')))?.[0] ?? null;
  const unchecked = new Set();
  // A file the owning adapter declares derived (adapters/profile-files.json) is made again on the target by
  // that adapter's own operations, so a load never copies it, even from a manifest an older save wrote.
  // How each adapter's app writes into its own settings file, by repo path (adapters/profile-files.json).
  const appWrites = new Map(Object.values(table).flatMap((v) => v.files.filter((f) => f.appWrites).map((f) => [f.repo, f.appWrites])));
  const derivedRepos = new Map(Object.entries(table).flatMap(([id, v]) => (v.derived ?? []).map((d) => [d.repo, { owner: id, reason: d.reason }])));
  const derived = [];
  for (const w of wanted({ dataRoot, profile, home, platform, includeSecrets })) {
    if (derivedRepos.has(w.repo)) { derived.push({ repo: w.repo, ...derivedRepos.get(w.repo) }); continue; }
    const target = expand(w.live);
    // A profile writes only under the home, or the CLIProxyAPI home it names; a live path that
    // climbs out or is absolute elsewhere is refused before anything is planned.
    if (![home, cliProxyApiHome].filter(Boolean).some((root) => within(root, target))) throw new LoadError('outside-home', w.repo + ' would be written to ' + target + ', outside the home this load writes to');
    // The machine's own values at the fields the profile omits are kept (adapters/profile-files.json).
    if ((w.only?.length || w.omit?.length) && existsSync(target) && sameAt(w.bytes.toString('utf8'), readFileSync(target, 'utf8'), { only: w.only ?? [], omit: w.omit ?? [] })) continue;
    if (w.omit?.length && existsSync(target)) w.bytes = Buffer.from(keepPaths(w.bytes.toString('utf8'), readFileSync(target, 'utf8'), w.omit));
    if (w.only?.length && existsSync(target)) w.bytes = Buffer.from(putPaths(w.bytes.toString('utf8'), readFileSync(target, 'utf8'), w.only));
    if (appWrites.has(w.repo) && existsSync(target) && sameWithAppWrites(w.bytes.toString('utf8'), readFileSync(target, 'utf8'), appWrites.get(w.repo))) continue;
    const want = sha256(w.bytes);
    const have = fileDigest(target);
    if (want === have) continue;
    const key = 'config:' + w.repo;
    const fresh = installing.has(ownerOf(w.repo));
    if (fresh) unchecked.add(key);
    observed[key] = { digest: fresh ? null : have };
    files.set(key, { target, bytes: w.bytes });
    // The live file is a second resource key: two profile files may name one live file, and sharing
    // it keeps the executor from running both writes at once, so the later one in plan order finds
    // the file changed and stops as a conflict whatever --jobs is (scripts/benchmark.mjs plants this).
    desired.push({ id: w.repo, adapterId: 'files', operation: 'configure', inputs: { repo: w.repo, live: w.live, sha256: want }, writes: [key], reads: ['file:' + target], soft: [...softAfterTools, ...ownLists(w.repo)], permissions: ['write-home'] });
  }
  // Signing keys the profile names and gpg here does not list as secret keys are imported once
  // every secrets/ file of this load is written, since their secret key files are among them.
  // signing is what heldKeys (src/signing.mjs) found on this machine.
  const sk = profile.signingKeys;
  if (sk && includeSecrets && signing && existsSync(path.join(dataRoot, sk.repo))) {
    const missing = sk.keys.filter((k) => !signing.held.includes(k));
    // agenv's own git is MinGit, which ships no gpg; Git for Windows or GnuPG from the winget list of
    // the same load brings the gpg the profile names, so the import waits for that entry instead.
    const gpgLists = lists.filter((l) => l.inputs?.list === 'packageLists.wingetPackages' && /^(winget:)?(Git\.Git|GnuPG\.GnuPG|GnuPG\.Gpg4win)$/i.test(l.inputs.item ?? '') && !l.block).map((l) => l.id);
    const gpgMayInstall = installing.has('gpg') || (platform === 'win32' && (installing.has('git') || gpgLists.length) && profile.git?.gpgProgram?.windows);
    const block = signing.gpg || gpgMayInstall ? {} : { block: { status: 'unsupported', code: 'missing-manager', reason: 'gpg is not on PATH and git names no gpg.program, so the signing keys cannot be imported; install Git for Windows or GnuPG and load again' } };
    if (missing.length) desired.push({ id: 'signing-keys', adapterId: 'signing-keys', operation: 'auth', inputs: { repo: sk.repo, keys: missing.join(',') }, writes: ['config:gpg/signing-keys'], soft: [...softAfterTools, ...gpgLists, ...desired.filter((d) => d.id.startsWith('secrets/')).map((d) => d.id)], permissions: ['write-home'], ...block });
  }
  if (toolPlan) {
    for (const t of toolPlan) {
      const pf = t.preflight;
      // A configure action writes the tool's settings and runs after the install or update of the
      // same tool (after). Its drift check covers the settings it writes, never the package an
      // earlier action in this plan installs, which would read as a conflict; the adapter's
      // configure route already judged at plan time whether the settings need writing.
      const configure = t.operation === 'configure';
      const key = (configure ? 'config:' : 'package:') + t.id + (configure ? '/settings' : '');
      observed[key] = { digest: configure ? null : t.state };
      desired.push({ id: (configure ? 'config:' : 'tool:') + t.id, adapterId: t.id, operation: t.operation, inputs: { ...(t.inputs ?? {}), ...(t.version ? { version: t.version } : {}) }, writes: [key], after: t.after.map((a) => 'tool:' + a), permissions: [...new Set(['network', ...(pf?.permissions ?? [])])], ...(pf?.status === 'blocked' ? { block: pf.blocked } : {}) });
    }
  } else {
    const found = new Set((inventory?.tools ?? []).filter((t) => t.installed).map((t) => t.id));
    for (const tool of profile.tools ?? []) {
      if (inventory && !found.has(tool.id)) desired.push({ id: 'tool:' + tool.id, adapterId: tool.id, operation: 'install', inputs: { version: tool.version }, writes: ['package:' + tool.id], permissions: ['network'] });
    }
  }
  for (const l of lists) desired.push({ ...l, soft: [...softAfterTools, ...(l.soft ?? [])] });
  for (const task of autostart.desired) desired.push({ ...task, soft: [...softAfterTools, ...lists.map((l) => l.id)] });
  const compiled = compilePlan({ profileRevision, platform: { os, arch: arch === 'arm64' ? 'arm64' : 'x64' }, desired, observed: { ...observed, ...autostart.observed }, support, approvedPermissions: ['write-home'], overrides, home });
  return { ...compiled, files, unchecked, derived };
}

// onProgress receives every executor event (start, running, end) as it happens, for a person
// watching the command; the load log under the state root receives the same events.
export async function applyLoad({ planned, approval, stateRoot, journal, jobs = 1, signal, adapters = {}, runId, actionTimeoutMs, heartbeatMs, onProgress = () => {} }) {
  if (approval !== planned.digest) throw new LoadError('approval-mismatch', 'approval does not name this plan');
  const id = runId ?? 'load-' + planned.digest.slice(0, 12) + '-' + Date.now();
  const filesAdapter = {
    async observe(keys) { return Object.fromEntries(keys.map((k) => [k, planned.files.has(k) && !planned.unchecked?.has(k) ? fileDigest(planned.files.get(k).target) : null])); },
    async apply(action) {
      const key = action.resourceKeys.find((k) => planned.files.has(k));
      const { target, bytes } = planned.files.get(key);
      const out = ownedWrite({ journal, stateRoot, runId: id, actionId: action.actionId, resourceKey: key, file: target, bytes });
      return { status: out.status, summary: 'wrote ' + action.inputs.repo, changedResources: out.status === 'changed' ? [key] : [], rollbackCapability: 'reversible' };
    },
  };
  const log = runLog(stateRoot, id);
  const run = await execute({ plan: planned.plan, adapters: { ...adapters, files: filesAdapter }, jobs, lockRoot: path.join(stateRoot, 'locks'), signal, consented: true, ...(actionTimeoutMs ? { actionTimeoutMs } : {}), ...(heartbeatMs ? { heartbeatMs } : {}), onEvent: (e) => { log(e); onProgress(e); } });
  return { ...run, runId: id };
}

// One JSON line per action start and end, and one per minute an action keeps running, in a file per
// Seoul day under <state root>/logs, so a load that stops or stalls names the step it was on and how
// long each step took. It carries ids, adapters, operations, statuses, durations and the cause of an
// action that did not complete, never file contents or settings values.
function runLog(stateRoot, runId) {
  const dir = path.join(stateRoot, 'logs');
  return (e) => {
    const day = new Date(e.at + 9 * 3600_000).toISOString().slice(0, 10);
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, 'load-' + day + '.jsonl'), JSON.stringify({ runId, ...e, at: new Date(e.at).toISOString() }) + '\n');
    } catch {
      // A log that cannot be written never stops the load it describes; the journal and the
      // results still carry every change.
    }
  };
}
