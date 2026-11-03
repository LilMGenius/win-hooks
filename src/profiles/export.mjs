// A public profile built from a personal save by allowlist. Only named facts leave the save: tool
// ids with pinned versions, and the settings an adapter owns that a recipe may carry. Nothing else
// in the save is read, so its files, secrets, paths, endpoints and account ids cannot reach the
// output; scanPublic then checks the result for anything shaped like them before it is written.
import { canonical } from '../canonical.mjs';
import { declarationFor } from '../lifecycle.mjs';
import { parse } from '../schema.mjs';

// npm global package -> the adapter that owns that tool. A package not listed is not exported.
export const NPM_TOOLS = Object.freeze({ '@openai/codex': 'codex', '@bitkyc08/opencodex': 'opencodex', 'omo-ai': 'lazycodex' });
// Desktop apps a save names -> the adapters that own them; versions come from this machine's
// inventory, since a save does not record them.
export const APP_TOOLS = Object.freeze({ vscode: ['vscode', 'vscode-cli'], 'codex-app': ['codex'], 'claude-desktop': ['claude-code'] });

const splitPackage = (spec) => { const at = spec.lastIndexOf('@'); return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, null]; };

// manifest: the personal save's manifest.json. versions: adapter id -> version this machine runs,
// for tools the save names without one. Returns the profile and what was left out, and why.
export function exportProfile({ manifest, versions = {}, registry, id, creator, intendedWorkflow, license = 'MIT', authorshipKind = 'original', platforms = [{ os: 'windows', arch: 'x64' }] }) {
  const tools = new Map();
  const omitted = [];
  const add = (tool, version, from) => {
    if (!registry.get(tool)) { omitted.push({ tool, from, reason: 'no adapter is registered for it' }); return; }
    if (!version) { omitted.push({ tool, from, reason: 'no pinned version is known' }); return; }
    tools.set(tool, version);
  };
  for (const spec of manifest.npmGlobals ?? []) {
    const [name, version] = splitPackage(spec);
    if (NPM_TOOLS[name]) add(NPM_TOOLS[name], version, 'npmGlobals');
  }
  const release = manifest.cliProxyApi?.release?.match(/^CLIProxyAPI_(\d+\.\d+\.\d+)$/)?.[1];
  if (manifest.cliProxyApi) add('cli-proxy-api', release, 'cliProxyApi.release');
  if (manifest.git) add('git', versions.git, 'git');
  for (const app of manifest.desktopApps ?? []) for (const tool of APP_TOOLS[app.id] ?? []) if (!tools.has(tool)) add(tool, versions[tool], 'desktopApps');
  const settings = {};
  const hosts = [];
  if (manifest.claudePlugins?.marketplaces?.['win-hooks']) hosts.push('claude');
  if (manifest.codexPlugins?.marketplaces?.['win-hooks']) hosts.push('codex');
  if (hosts.length) { add('win-hooks', versions['win-hooks'], 'plugin marketplaces'); if (tools.has('win-hooks')) settings['win-hooks'] = { hosts }; }
  // Declared permissions: every permission an install, update or configure route of a selected tool
  // asks for on the profile's platforms, so adoption shows the whole scope up front.
  const permissions = new Set(['network']);
  for (const [tool] of tools) for (const p of platforms) for (const op of ['install', 'update', 'configure']) {
    const d = declarationFor(registry.get(tool), op, { windows: 'win32', macos: 'darwin', linux: 'linux' }[p.os]);
    for (const x of d.supported ? d.permissions ?? [] : []) if (['network', 'write-home', 'path', 'schedule', 'service', 'elevate', 'auth'].includes(x)) permissions.add(x);
  }
  const profile = {
    schemaVersion: 1, kind: 'public-profile', id, creator, authorshipKind, license, intendedWorkflow, platforms,
    tools: [...tools].sort(([a], [b]) => a.localeCompare(b)).map(([tool, version]) => ({ id: tool, version })),
    settings, permissions: [...permissions].sort(), collectionWindow: { maxAgeDays: 30 },
  };
  parse('profile', profile);
  return { profile, omitted: omitted.sort((a, b) => a.tool.localeCompare(b.tool)) };
}

// Anything in a public file shaped like private data: an absolute path, a home or user folder, a
// private or loopback endpoint, an email, a token or key prefix, a GUID-shaped account id, or a test
// canary. Returns where each was found; an empty list is the only passing result.
const PRIVATE = [
  ['absolute-path', /(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|\/(?:home|Users|root|var|etc|opt|srv|tmp)\/)/],
  ['home-token', /\{HOME\}|\{\{HOME|%USERPROFILE%|\$HOME\b|~\//],
  ['private-endpoint', /\b(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)\b/i],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/],
  ['credential', /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/],
  ['account-id', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['canary', /AGENV_CANARY_/],
];
export function scanPublic(value, where = '$') {
  const found = [];
  const walk = (v, at) => {
    if (typeof v === 'string') { for (const [kind, re] of PRIVATE) if (re.test(v)) found.push({ kind, at }); }
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, at + '[' + i + ']'));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { walk(k, at + '.' + k + '(key)'); walk(x, at + '.' + k); }
  };
  walk(value, where);
  return found;
}

// Reviewable bytes: keys sorted, two-space indent. A revision's digest is the sha256 of these bytes.
export const profileBytes = (profile) => JSON.stringify(JSON.parse(canonical(profile)), null, 2) + '\n';

