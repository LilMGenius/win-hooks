// opencodex (lidge-jun/opencodex, npm @bitkyc08/opencodex) as an optional provider route for Codex.
// It is installed only when a profile selects it, so a profile using Codex directly never gains an
// action that touches Codex's config. When selected, the route Codex will take next is read from the
// config Codex itself reads (CODEX_HOME/config.toml): opencodex wires Codex either through a
// [model_providers.opencodex] table or through openai_base_url, and the proxy's /healthz must answer
// at that address. Credentials are the person's: opencodex holds them in its own home, and agenv
// never infers or copies them. Uninstall removes the service, the shim and the package, restores
// native Codex through opencodex's own stop, and keeps ~/.opencodex (accounts, providers).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, route, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { npmRoute } from '../npm-global.mjs';
import { readIfPresent } from '../probes.mjs';

export const PACKAGE = '@bitkyc08/opencodex';
export const DEFAULT_PORT = 10100;
export const SOURCES = Object.freeze({
  readme: 'https://github.com/lidge-jun/opencodex/blob/main/README.md',
  installed: 'https://github.com/lidge-jun/opencodex/blob/main/AGENTS_INSTALL.md',
  npm: 'https://www.npmjs.com/package/@bitkyc08/opencodex',
  wiring: 'https://github.com/lidge-jun/opencodex/blob/main/src/codex/inject/config-toml.ts',
  cli: 'https://github.com/lidge-jun/opencodex/blob/main/src/cli/registry.ts',
  agents: 'https://opencodex.me/getting-started/for-agents/',
});

export const codexHome = (ctx) => (ctx.env ?? process.env).CODEX_HOME || path.join(ctx.home, '.codex');

// The keys of config.toml that decide where Codex sends its next request. A table is read up to the
// next table header; only the top-level model_provider and openai_base_url and the selected provider's
// base_url matter, so this reads those and nothing else.
export function codexRouteOf(text) {
  if (text == null) return { kind: 'direct', provider: 'openai', baseUrl: null, reason: 'no config.toml' };
  const lines = String(text).split(/\r?\n/);
  const top = {};
  const tables = {};
  let table = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) { table = header[1].trim(); continue; }
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"$/);
    if (!kv) continue;
    if (table === null) top[kv[1]] = kv[2];
    else (tables[table] ??= {})[kv[1]] = kv[2];
  }
  const provider = top.model_provider ?? 'openai';
  if (provider !== 'openai') {
    const t = tables['model_providers.' + provider] ?? tables['model_providers."' + provider + '"'];
    return { kind: provider === 'opencodex' ? 'opencodex' : 'other-provider', provider, baseUrl: t?.base_url ?? null };
  }
  if (top.openai_base_url) return { kind: 'base-url', provider, baseUrl: top.openai_base_url };
  return { kind: 'direct', provider, baseUrl: null };
}

export function readCodexRoute(ctx) {
  return codexRouteOf(readIfPresent(() => readFileSync(path.join(codexHome(ctx), 'config.toml'), 'utf8')));
}

// The address opencodex listens on for this profile.
export const endpointFor = (inputs = {}) => 'http://127.0.0.1:' + (inputs.port ?? DEFAULT_PORT) + '/v1';

// What Codex will do next, judged against the profile's choice: a direct profile must stay direct,
// a proxy profile must point at the selected endpoint and that endpoint must answer /healthz.
export async function judgeRoute(route, { selected, endpoint, fetchImpl = fetch }) {
  if (!selected) return route.kind === 'direct' ? { status: 'satisfied', route } : { status: 'conflict', route, reason: 'the profile uses Codex directly, but config.toml routes it through ' + (route.baseUrl ?? route.provider) };
  if (route.kind === 'direct' || route.kind === 'other-provider') return { status: 'failed', route, reason: 'the profile selects opencodex at ' + endpoint + ', but Codex will next use ' + (route.kind === 'direct' ? 'its built-in OpenAI route' : 'provider ' + route.provider) };
  if (String(route.baseUrl).replace(/\/+$/, '') !== endpoint) return { status: 'failed', route, reason: 'Codex points at ' + route.baseUrl + ', not the selected ' + endpoint };
  const health = endpoint.replace(/\/v1$/, '') + '/healthz';
  try {
    const res = await fetchImpl(health, { signal: AbortSignal.timeout(5000) });
    if (res.status !== 200) return { status: 'failed', route, reason: health + ' answered ' + res.status };
  } catch (e) {
    return { status: 'failed', route, reason: health + ' did not answer: ' + (e.cause?.code ?? e.message) };
  }
  return { status: 'satisfied', route, reachable: true };
}

const base = commandAdapter({ id: 'opencodex', commands: ['ocx'] });
export async function detect(ctx) {
  const d = await base.detect(ctx);
  return { ...d, codexRoute: readCodexRoute(ctx) };
}

const ocx = (args, { allowFailure = false } = {}) => ({ run: ['ocx', ...args], allowFailure });

export const adapters = [
  lifecycleAdapter({
    id: 'opencodex',
    surface: 'service',
    commands: ['ocx'],
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '2.97.0',
    operations: {
      install: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.readme }),
      update: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.readme }),
      // Points Codex at the running proxy (ocx ensure re-injects openai_base_url) or back to its
      // native route with opencodex's own commands, then reads the route Codex will use. Native is
      // ocx stop, which stops the proxy and restores native Codex: ocx restore keeps the proxy but
      // needs the config.json only the interactive ocx init writes, and answers "desired state was
      // not saved (missing)" without it.
      configure: route({
        os: ['windows', 'macos', 'linux'], manager: 'ocx', permissions: ['write-home'], source: SOURCES.cli, requires: ['codex'],
        plan: (ctx, inputs) => (inputs.route === 'direct' ? [ocx(['service', 'stop'], { allowFailure: true }), ocx(['stop'])] : [ocx(['ensure'])]),
        verify: async (after, inputs, ctx) => (await judgeRoute(after.codexRoute, { selected: inputs.route !== 'direct', endpoint: endpointFor(inputs), fetchImpl: ctx.fetchImpl })).status === 'satisfied',
      }),
      repair: unsupported('opencodex repairs only its background service, which the service operation carries (ocx service repair)', SOURCES.readme),
      auth: userAuth({ instruction: 'add providers and ChatGPT accounts yourself in the dashboard (ocx gui) or with ocx account; agenv never infers credentials from team membership and copies none', source: SOURCES.readme }),
      service: route({
        os: ['windows', 'macos', 'linux'], manager: 'ocx', permissions: ['service'], source: SOURCES.readme,
        plan: (ctx, inputs) => (inputs.state === 'stopped' ? [ocx(['service', 'stop'])] : inputs.state === 'absent' ? [ocx(['service', 'uninstall'])] : [ocx(['service', 'install'])]),
        verify: async (after, inputs, ctx) => {
          const health = endpointFor(inputs).replace(/\/v1$/, '') + '/healthz';
          const up = await (ctx.fetchImpl ?? fetch)(health, { signal: AbortSignal.timeout(5000) }).then((r) => r.status === 200, () => false);
          return (inputs.state ?? 'running') === 'running' ? up : !up;
        },
      }),
      uninstall: npmRoute({ pkg: PACKAGE, verb: 'uninstall', source: SOURCES.readme, extra: { plan: () => [ocx(['service', 'uninstall'], { allowFailure: true }), ocx(['codex-shim', 'uninstall'], { allowFailure: true }), ocx(['stop'], { allowFailure: true }), { run: ['npm', 'uninstall', '-g', PACKAGE] }] } }),
    },
  }),
];
