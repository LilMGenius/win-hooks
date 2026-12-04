import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifySource(source) {
  const run = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const root = run(source, 'rev-parse', '--show-toplevel');
  const git = (...args) => run(root, ...args);
  git('fetch', '--quiet', 'origin');
  const remote = git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD');
  const behind = Number(git('rev-list', '--count', `HEAD..${remote}`));
  // git names the top level by its long path, so an 8.3 alias in the source (a Windows TEMP like RUNNER~1) is resolved first.
  const relative = path.relative(root, realpathSync.native(source)).split(path.sep).join('/');
  const files = git('ls-tree', '-r', '--name-only', '-z', remote, '--', relative || '.').split('\0');
  const skills = files.filter(file => file === 'SKILL.md' || file.endsWith('/SKILL.md')).map(file => path.posix.dirname(file));
  const missing = skills.filter(skill => !existsSync(path.join(root, skill)));
  // A skill the default branch changed after this checkout left it stays old in every agent home, though its folder is there.
  const changed = behind ? git('diff', '--name-only', '-z', `HEAD...${remote}`, '--', relative || '.').split('\0').filter(Boolean) : [];
  const stale = skills.filter(skill => !missing.includes(skill) && changed.some(file => skill === '.' || file.startsWith(`${skill}/`)));
  // A detached HEAD follows no branch, so nothing moves it to a newer default branch and its skills age without a word.
  let branch = '';
  try { branch = git('symbolic-ref', '--quiet', '--short', 'HEAD'); } catch { branch = ''; }
  const failures = [];
  if (!branch) failures.push(`${root}: HEAD is detached at ${git('rev-parse', '--short', 'HEAD')}, so nothing moves it past ${remote}; switch it to a branch that tracks ${remote}`);
  if (!missing.length && !stale.length) return failures;
  const log = path.join(root, '.re0', 'catchup.log');
  const lines = existsSync(log) ? readFileSync(log, 'utf8').split(/\r?\n/) : [];
  const refusal = lines.filter(line => /옮기지 않|원격에 없는 내용/.test(line)).at(-1);
  const why = `${root} is ${behind} commits behind ${remote}${refusal ? `; ${refusal}` : ''}`;
  return [
    ...failures,
    ...missing.map(skill => `${path.posix.basename(skill)}: ${why}`),
    ...stale.map(skill => `${path.posix.basename(skill)}: changed on ${remote}; ${why}`),
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const failures = process.argv.slice(2).flatMap(verifySource);
    for (const failure of failures) console.error(failure);
    if (failures.length) process.exitCode = 1;
    else console.log('Skill sources sit on a branch and contain every skill of their fetched default branch as it stands there');
  } catch (error) { console.error(`Cannot verify skill source: ${error.message}`); process.exitCode = 1; }
}
