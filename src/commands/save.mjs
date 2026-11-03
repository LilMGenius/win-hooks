// agenv save: capture this machine into the profile's data root. Without --approve it prints the
// preview and its digest and changes nothing; with the digest of that exact preview it writes.
import { readPolicy } from '../collect.mjs';
import { commitSave, prepareSave, SaveError } from '../save.mjs';
import { EXIT } from '../schema.mjs';
import { cliProxyApiHome, profileRoot } from './context.mjs';

export async function save(values, m) {
  const { dataRoot, profile } = profileRoot(values, m.env);
  const prepared = await prepareSave({ dataRoot, profile, home: m.home, platform: m.platform, cliProxyApiHome: cliProxyApiHome(profile, m.home, m.platform), includeSecrets: Boolean(values['include-secrets']), policy: await readPolicy(m.stateRoot) });
  const p = prepared.preview;
  const lines = [...p.changes.map((c) => (c.after === null ? 'remove ' : c.before === null ? 'add ' : 'update ') + c.path), ...p.listChanges.map((l) => 'list ' + l.key + ': -' + l.removed.length + ' +' + l.added.length), ...p.authRequirements.map((a) => 'not saved, sign in on the target machine: ' + a.repo), ...p.conflicts.map((c) => 'conflict ' + c.repo + ': ' + c.reason), ...p.refused.map((r) => 'refused ' + r.repo + ': ' + r.reason), ...p.failures.map((f) => 'failed ' + f.repo + ': ' + f.reason)];
  const report = { preview: { digest: p.digest, changes: p.changes, listChanges: p.listChanges, authRequirements: p.authRequirements, conflicts: p.conflicts, refused: p.refused, failures: p.failures } };
  if (prepared.status === 'satisfied') return { status: 'satisfied', exitCode: EXIT.ok, ...report, lines: ['nothing to save; the profile matches this machine'] };
  if (p.blocked) return { status: prepared.status, exitCode: prepared.status === 'conflict' ? EXIT.conflict : EXIT.failure, ...report, lines };
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [...lines, 'to write these changes run: agenv save --approve ' + p.digest] };
  try {
    const done = commitSave(prepared, { approval: values.approve });
    return { status: done.status, exitCode: EXIT.ok, ...report, written: done.written, lines: done.written.map((w) => 'wrote ' + w) };
  } catch (e) {
    if (e instanceof SaveError) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [e.message + '; the current preview is ' + p.digest] };
    throw e;
  }
}
