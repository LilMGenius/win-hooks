// Gemini CLI (npm @google/gemini-cli, command gemini; https://github.com/google-gemini/gemini-cli)
// through the npm route its README documents (npm install -g @google/gemini-cli), at an exact
// version, with the node prerequisite. Its user settings are ~/.gemini/settings.json, which carries
// the MCP servers the profile restores; Google sign-in (oauth_creds.json, google_accounts.json) and
// an API key in the environment stay the person's and are never captured. Since 2026-06-18 Google's
// free and Google AI plan access moved to the Antigravity CLI, so the CLI needs an API key or a paid
// plan; that is the person's auth step.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, notApplicable, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { npmRoute } from '../npm-global.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const PACKAGE = '@google/gemini-cli';
export const SOURCES = Object.freeze({ readme: 'https://github.com/google-gemini/gemini-cli/blob/main/README.md', npm: 'https://www.npmjs.com/package/@google/gemini-cli' });

// What Gemini CLI keeps in the home, split into settings a profile carries and the person's own.
export const FILES = Object.freeze([
  { repo: 'configs/gemini/settings.json', live: '{HOME}/.gemini/settings.json', optional: true, secret: false, rewritePaths: true },
  { live: '{HOME}/.gemini/oauth_creds.json', secret: true, reason: 'Google sign-in tokens' },
  { live: '{HOME}/.gemini/google_accounts.json', secret: true, reason: 'the signed-in account' },
]);

const base = commandAdapter({ id: 'gemini', commands: ['gemini'] });
export async function detect(ctx) {
  const d = await base.detect(ctx);
  return { ...d, settings: settingsFiles(FILES, ctx) };
}

export const adapters = [
  lifecycleAdapter({
    id: 'gemini',
    commands: ['gemini'],
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '0.66.0',
    operations: {
      install: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.readme }),
      update: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.readme }),
      configure: notApplicable('~/.gemini/settings.json is a profile file, which load restores', SOURCES.readme),
      repair: unsupported('the Gemini CLI documents no repair; reinstall at the pinned version', SOURCES.readme),
      auth: userAuth({ instruction: 'sign in yourself with gemini (Sign in with Google) or set GEMINI_API_KEY in your own environment; agenv copies no credential', source: SOURCES.readme }),
      service: unsupported('the Gemini CLI runs no background service', SOURCES.readme),
      uninstall: npmRoute({ pkg: PACKAGE, verb: 'uninstall', source: SOURCES.npm }),
    },
  }),
];

