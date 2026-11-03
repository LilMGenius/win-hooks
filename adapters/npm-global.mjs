// Routes for a CLI its publisher ships as a global npm package. npm verifies every tarball against
// the integrity hash the registry records, and installs the exact version named, so the pin is exact.
// A copy another manager installed is never replaced (owner npm), and a person's data the tool keeps
// in its own home directory is not npm's and is never removed by uninstall.
import { route } from '../src/lifecycle.mjs';

export const NPM_HINT = 'npm comes with Node.js; select the node adapter to install it';

export function npmRoute({ pkg, verb, source, oses = ['windows', 'macos', 'linux'], requires = ['node'], permissions = ['network', 'write-home'], extra = {} }) {
  const plan = verb === 'uninstall'
    ? () => [{ run: ['npm', 'uninstall', '-g', pkg] }]
    : (ctx, { version }) => [{ run: ['npm', 'install', '-g', pkg + '@' + version] }];
  // npm arrives with the node prerequisite, so a machine without it yet is not blocked at planning.
  const managerFrom = requires.includes('node') ? 'node' : null;
  return route({ os: oses, manager: 'npm', managerHint: NPM_HINT, managerFrom, owner: 'npm', pin: 'exact', requires, permissions, installRoot: 'the npm global prefix, for this user', integrity: 'npm checks each tarball against the registry integrity hash', source, plan, ...extra });
}
