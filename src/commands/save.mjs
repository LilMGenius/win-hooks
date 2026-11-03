// agenv save: capture this machine into the profile's data root. Without --approve it prints the
// preview and its digest and changes nothing; with the digest of that exact preview it writes.
import { readPolicy } from '../collect.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { builtinRegistry, inspect } from '../inventory.mjs';
import { commitSave, prepareSave, preview, SaveError } from '../save.mjs';
import { EXIT } from '../schema.mjs';
import { ensureSnapshot, publishSnapshot, SnapshotError } from '../snapshot.mjs';
import { cliProxyApiHome, profileRoot, UsageError } from './context.mjs';
import { withTools } from './init.mjs';

// With no --data-root and no AGENV_DATA_ROOT, save goes to the snapshot repository S that
// snapshotDefaults names; --create makes S first. An approved save into S is committed and pushed.
export async function save(values, m) {
  let snapshot = null;
  if (!values['data-root'] && !m.env.AGENV_DATA_ROOT) {
    try { snapshot = await ensureSnapshot(m, { create: Boolean(values.create) }); }
    catch (e) { if (e instanceof SnapshotError) return { status: 'failed', exitCode: e.code === 'no-snapshot' ? EXIT.invalidInput : EXIT.failure, error: e.code, lines: [e.message] }; throw e; }
  }
  const { dataRoot, profile: saved } = profileRoot(snapshot ? { ...values, 'data-root': snapshot.dataRoot } : values, m.env);
  // --select adds tools to the profile: their pins and settings files join the manifest in this
  // same preview, so the person approves the new selection together with what it captures.
  let profile = saved;
  let manifestBytes = null;
  if (values.select) {
    const ids = values.select.split(',').map((s) => s.trim()).filter(Boolean);
    const registry = await builtinRegistry();
    for (const id of ids) if (!registry.get(id)) throw new UsageError('unknown tool for --select: ' + id + ' (known: ' + registry.ids().join(', ') + ')');
    const inventory = await inspect({ registry, select: ids, ctx: { env: m.env, platform: m.platform, home: m.home } });
    profile = withTools(saved, ids, inventory, (id) => Boolean(registry.get(id)?.lifecycle));
    const now = readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8');
    const next = JSON.stringify(profile, null, 2) + '\n';
    if (next !== now) manifestBytes = Buffer.from(next);
  }
  const where = snapshot ? { snapshot: { dataRoot, repository: snapshot.repository, visibility: snapshot.visibility, created: snapshot.created } } : {};
  let prepared = await prepareSave({ dataRoot, profile, home: m.home, platform: m.platform, cliProxyApiHome: cliProxyApiHome(profile, m.home, m.platform), includeSecrets: Boolean(values['include-secrets']), policy: await readPolicy(m.stateRoot) });
  if (manifestBytes) { prepared.entries.push({ repo: 'manifest.json', bytes: manifestBytes }); prepared = preview({ ...prepared, preview: null }); }
  const p = prepared.preview;
  const lines = [...p.changes.map((c) => (c.after === null ? 'remove ' : c.before === null ? 'add ' : 'update ') + c.path), ...p.listChanges.map((l) => 'list ' + l.key + ': -' + l.removed.length + ' +' + l.added.length), ...p.authRequirements.map((a) => 'not saved, sign in on the target machine: ' + a.repo), ...p.conflicts.map((c) => 'conflict ' + c.repo + ': ' + c.reason), ...p.refused.map((r) => 'refused ' + r.repo + ': ' + r.reason), ...p.failures.map((f) => 'failed ' + f.repo + ': ' + f.reason)];
  const report = { ...where, preview: { digest: p.digest, changes: p.changes, listChanges: p.listChanges, authRequirements: p.authRequirements, conflicts: p.conflicts, refused: p.refused, failures: p.failures } };
  if (prepared.status === 'satisfied') return { status: 'satisfied', exitCode: EXIT.ok, ...report, lines: ['nothing to save; the profile matches this machine'] };
  if (p.blocked) return { status: prepared.status, exitCode: prepared.status === 'conflict' ? EXIT.conflict : EXIT.failure, ...report, lines };
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [...lines, 'to write these changes run: agenv save --approve ' + p.digest] };
  try {
    const done = commitSave(prepared, { approval: values.approve });
    const pushed = snapshot && done.written.length ? await publishSnapshot(dataRoot, m, done.written) : null;
    return { status: done.status, exitCode: EXIT.ok, ...report, written: done.written, ...(pushed ? { pushed } : {}), lines: [...done.written.map((w) => 'wrote ' + w), ...(pushed ? ['pushed ' + pushed.commit.slice(0, 12) + ' to ' + snapshot.repository + ' (' + snapshot.visibility + ')'] : [])] };
  } catch (e) {
    if (e instanceof SaveError) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [e.message + '; the current preview is ' + p.digest] };
    throw e;
  }
}
