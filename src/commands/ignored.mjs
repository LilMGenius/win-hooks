// agenv ignored: keeps the ignored files a person chose (ledgers, evidence, notes) in their private profile, and puts them back on
// another machine. Without --approve it lists what it would do and a digest and changes nothing; with that digest it does exactly that.
// Nothing leaves this machine on its own: the copy goes into the profile folder, which the person publishes or not.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_CLASSES, validateClasses } from '../ignored/classes.mjs';
import { scanRoots } from '../ignored/scan.mjs';
import { applyCollect, applyRestore, planCollect, planRestore } from '../ignored/store.mjs';
import { selectDataRoot } from '../runtime.mjs';
import { EXIT } from '../schema.mjs';
import { remoteOf } from '../snapshot.mjs';
import { UsageError } from './context.mjs';

const USAGE = 'usage: agenv ignored --root <folder holding repositories>... [--class <names>] [--classes <file>] [--data-root <profile>] [--approve <digest>]\n       agenv ignored --restore --root <folder>... [--data-root <profile>] [--approve <digest>]';

// The classes in play: the defaults or a person's classes file, narrowed to the names --class lists.
function classes(values) {
  const all = chosen(values);
  if (!values.class) return all;
  const names = values.class.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = names.filter((n) => !(n in all));
  if (unknown.length) throw new UsageError('No class named ' + unknown.join(', ') + '; the classes are ' + Object.keys(all).join(', ') + '.');
  return Object.fromEntries(names.map((n) => [n, all[n]]));
}

function chosen(values) {
  if (!values.classes) return DEFAULT_CLASSES;
  let parsed;
  try { parsed = JSON.parse(readFileSync(path.resolve(values.classes), 'utf8')); } catch (e) { throw new UsageError('The classes file ' + values.classes + ' could not be read as JSON (' + (e.code ?? e.message) + ').'); }
  try { return validateClasses(parsed); } catch (e) { throw new UsageError(e.message); }
}

// The profile may hold private notes, so it must be a private repository, as for secrets: a public, unknown or missing remote is refused.
async function profileIsPrivate(dataRoot, m) {
  let remote;
  try { remote = await (m.remoteOf ?? remoteOf)(dataRoot, m); } catch (e) { remote = { repository: null, visibility: null, error: e.message }; }
  if (remote.visibility === 'private') return null;
  return !remote.repository ? 'the profile folder has no GitHub origin remote' : remote.repository + ' is ' + (remote.visibility ?? 'of unknown visibility');
}

const approveLine = (values, digest) => 'agenv ignored' + (values.restore ? ' --restore' : '') + (values.classes ? ' --classes ' + path.resolve(values.classes) : '') + (values.class ? ' --class ' + values.class : '') + ' ' + (values.root ?? []).map((r) => '--root ' + path.resolve(r)).join(' ') + (values['data-root'] ? ' --data-root ' + path.resolve(values['data-root']) : '') + ' --approve ' + digest;

export async function ignoredCommand(values, m) {
  const roots = (values.root ?? []).map((r) => path.resolve(r));
  if (!roots.length) throw new UsageError('Name the folders that hold your repositories with --root <folder>.\n' + USAGE);
  let dataRoot;
  try { dataRoot = selectDataRoot({ flag: values['data-root'] ? path.resolve(values['data-root']) : undefined, env: m.env }); } catch (e) { throw new UsageError(e.message); }
  const restore = Boolean(values.restore);
  let plan;
  let left = null;
  try {
    if (restore) plan = planRestore({ dataRoot, roots });
    else {
      const found = await scanRoots({ roots, classes: classes(values), env: m.env });
      plan = planCollect({ dataRoot, files: found.files });
      left = found.left;
    }
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(e.message, EXIT.failure);
  }
  // A long plan is shown as its first lines and a count per class; the digest covers every action.
  const SHOWN = 40;
  const lines = plan.actions.slice(0, SHOWN).map((a) => a.action + ' ' + a.path + ' (' + a.class + ')');
  if (plan.actions.length > SHOWN) {
    const perClass = {};
    for (const a of plan.actions) perClass[a.class] = (perClass[a.class] ?? 0) + 1;
    lines.push('... and ' + (plan.actions.length - SHOWN) + ' more; in all ' + plan.actions.length + ' (' + Object.entries(perClass).map(([c, n]) => n + ' ' + c).join(', ') + '). Narrow it with --class <names> or your own --classes file.');
  }
  for (const k of plan.kept ?? []) lines.push('keep ' + k.path + ': ' + k.why);
  const notes = [];
  if (left) {
    const parts = [['dependency or build folders', left.dependencyOrBuild], ['secret-shaped files', left.secretShaped], ['files that are not text', left.notText], ['files over the size limit', left.tooLarge]].filter(([, n]) => n);
    if (parts.length) notes.push('left out: ' + parts.map(([w, n]) => n + ' ' + w).join(', '));
  }
  if (plan.elsewhere) notes.push(plan.elsewhere + ' copies belong to repositories that are not under these roots');
  const preview = { digest: plan.digest, actions: plan.actions.map(({ action, path: p, class: c, bytes, sha256 }) => ({ action, path: p, class: c, bytes, sha256 })), same: plan.same, kept: plan.kept ?? [], left };
  if (!plan.actions.length) return { status: 'satisfied', exitCode: EXIT.ok, preview, lines: [...lines, ...notes, restore ? 'nothing to restore; every copy is already here or kept' : 'nothing to copy; the profile already holds every chosen file as it is'] };
  if (values.approve !== plan.digest) {
    const tail = values.approve ? 'that approval is for another preview' : (restore ? 'files are written into the repositories under your roots' : 'copies go into ' + path.join(dataRoot, 'ignored') + ', which must be a private repository');
    return { status: 'needs-consent', exitCode: EXIT.userAction, preview, next: approveLine(values, plan.digest), lines: [...lines, ...notes, tail + '; to do exactly this run: ' + approveLine(values, plan.digest)] };
  }
  if (!restore) {
    const why = await profileIsPrivate(dataRoot, m);
    if (why) return { status: 'failed', exitCode: EXIT.failure, preview, lines: ['nothing was copied: ' + why + ', and ignored files are kept only in a private repository'] };
  }
  const done = restore ? applyRestore({ plan }) : applyCollect({ dataRoot, plan });
  return { status: 'changed', exitCode: EXIT.ok, preview, written: done, lines: [...done.map((p) => (restore ? 'restored ' : 'copied ') + p), ...notes] };
}
