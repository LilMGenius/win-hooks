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
  const missing = files.filter(file => (file === 'SKILL.md' || file.endsWith('/SKILL.md')) && !existsSync(path.dirname(path.join(root, file))));
  if (!missing.length) return [];
  const log = path.join(root, '.re0', 'catchup.log');
  const lines = existsSync(log) ? readFileSync(log, 'utf8').split(/\r?\n/) : [];
  const refusal = lines.filter(line => /옮기지 않|원격에 없는 내용/.test(line)).at(-1);
  return missing.map(file => `${path.basename(path.dirname(file))}: ${root} is ${behind} commits behind ${remote}${refusal ? `; ${refusal}` : ''}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const failures = process.argv.slice(2).flatMap(verifySource);
    for (const failure of failures) console.error(failure);
    if (failures.length) process.exitCode = 1;
    else console.log('Skill sources contain every skill in their fetched default branch');
  } catch (error) { console.error(`Cannot verify skill source: ${error.message}`); process.exitCode = 1; }
}
