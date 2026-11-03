// OpenCode (npm opencode-ai, command opencode; https://opencode.ai/docs/) through the npm route the
// docs list, at an exact version with the node prerequisite. The docs warn that OpenCode 1 and 2
// share the opencode command and cannot be installed side by side, so a copy another installer put
// on PATH (the curl script, Homebrew) is a conflict, never replaced. Settings live under
// ~/.config/opencode: antigravity.json is a plain setting; opencode.json names MCP servers with
// tokens in their headers and environment, so it is a secret the snapshot never captures, and
// antigravity-accounts.json is the person's account list.
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, notApplicable, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { npmRoute } from '../npm-global.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const PACKAGE = 'opencode-ai';
export const SOURCES = Object.freeze({ docs: 'https://opencode.ai/docs/', npm: 'https://www.npmjs.com/package/opencode-ai' });

export const FILES = Object.freeze([
  { repo: 'configs/opencode/antigravity.json', live: '{HOME}/.config/opencode/antigravity.json', optional: true, secret: false },
  { repo: 'secrets/opencode/opencode.json', live: '{HOME}/.config/opencode/opencode.json', optional: true, secret: true, reason: 'MCP server tokens in headers and environment' },
  { live: '{HOME}/.config/opencode/antigravity-accounts.json', secret: true, reason: 'signed-in accounts' },
  { live: '{HOME}/.local/share/opencode/auth.json', secret: true, reason: 'provider credentials from opencode auth login' },
]);

const base = commandAdapter({ id: 'opencode', commands: ['opencode'] });
export async function detect(ctx) {
  const d = await base.detect(ctx);
  return { ...d, settings: settingsFiles(FILES, ctx) };
}

export const adapters = [
  lifecycleAdapter({
    id: 'opencode',
    commands: ['opencode'],
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '1.19.5',
    operations: {
      install: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.docs }),
      update: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.docs }),
      configure: notApplicable('the settings under ~/.config/opencode are profile files, which load restores; opencode.json stays a secret', SOURCES.docs),
      repair: unsupported('OpenCode documents no repair; reinstall at the pinned version', SOURCES.docs),
      auth: userAuth({ instruction: 'sign in to your providers yourself with opencode auth login; agenv copies no credential', source: SOURCES.docs }),
      service: unsupported('opencode runs no background service agenv manages', SOURCES.docs),
      uninstall: npmRoute({ pkg: PACKAGE, verb: 'uninstall', source: SOURCES.npm }),
    },
  }),
];

