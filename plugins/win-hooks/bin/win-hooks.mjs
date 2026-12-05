#!/usr/bin/env node
// win-hooks CLI - the single entry point. The plugin's own SessionStart and
// UserPromptSubmit hooks land here too, via hooks/run-hook.cmd -> hooks/run.mjs.
//
//   heal [host]    silent repair; --changed-only skips when no plugin's hooks
//                  changed since the last run (the near-free per-prompt guard);
//                  --announce speaks the result into the session (CASE-32)
//   status [host]  report, change nothing
//   patch [host]   report, repair what is not healthy, prove the result
//
// Progress goes to stderr, never stdout: a UserPromptSubmit hook's stdout is
// injected into the model's context. `status`, `patch`, and an announced heal
// are the exceptions - a person asked for the first two, and the third is a
// session-start hook, whose stdout both hosts inject into the session as it
// stands (CASE-32).

import { isWindows } from '../src/env.mjs';
import { HOSTS } from '../src/hosts.mjs';
import { heal, inspect, observePluginRoots } from '../src/heal.mjs';
import { watchRoots } from '../src/watch.mjs';

const USAGE = 'usage: win-hooks [heal|status|patch|watch] [claude|codex] [--changed-only] [--announce]';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const words = args.filter((a) => !a.startsWith('--'));
const command = ['heal', 'status', 'patch', 'watch'].includes(words[0]) ? words.shift() : 'heal';
const hostIds = words.length ? words : Object.keys(HOSTS);

if (hostIds.some((id) => !HOSTS[id])) {
  console.error(USAGE);
  process.exit(2);
}

if (!isWindows()) {
  // Hooks run natively on macOS and Linux. Nothing to repair is not an error.
  console.error('win-hooks: not Windows - your plugin hooks already run natively here.');
  process.exit(0);
}

if (command === 'watch') {
  for (const id of hostIds) watchRoots(HOSTS[id]);
} else if (command === 'heal') runHeal(flags.has('--announce'));
else {
  console.log(hostIds.map(command === 'patch' ? patchHost : statusOf).join('\n\n'));
  process.exit(0);
}

function runHeal(announce) {
  // A surviving SessionStart can restore the other host even when its own
  // win-hooks command no longer exists or the host has not dispatched it yet.
  if (announce) for (const fix of observePluginRoots(hostIds)) console.log('win-hooks: ' + fix);
  for (const id of hostIds) {
    try {
      const result = heal(id, { changedOnly: flags.has('--changed-only') });
      if (!result) continue;
      const lines = summarize(result);
      if (announce) lines.unshift(announcement(result));
      for (const line of lines) (announce ? console.log : console.error)(line);
    } catch (e) {
      // One broken host must not take the session down with it.
      console.error('win-hooks: ' + HOSTS[id].label + ' repair failed - ' + e.message);
    }
  }
}

// One line a person can read at session start. A silent happy path is
// indistinguishable from a hook the host never dispatched, and the run log
// cannot separate them either, since a manual repair writes the same line
// (CASE-32). Said once per session, never per prompt.
function announcement({ host, scanned, patched, issues, fixes }) {
  return 'win-hooks: ' + host.label + ' - ' + scanned + ' hook file(s) checked, '
    + patched.length + ' repaired, ' + Math.max(issues.length - fixes.length, 0) + ' issue(s) open';
}

function summarize({ host, patched, failed, settings, issues, fixes }) {
  const lines = [];
  for (const p of patched) lines.push('win-hooks: patched ' + p.plugin.id + ' (' + p.hooks.join(', ') + ')');
  for (const f of failed) lines.push('win-hooks: could not patch ' + f.plugin.id + ' - ' + f.error);
  const repaired = settings.filter((s) => !s.manual);
  if (repaired.length) lines.push('win-hooks: repaired ' + repaired.length + ' hook command(s) in ' + host.label + ' settings');
  for (const s of settings.filter((s) => s.manual)) lines.push('win-hooks: ' + s.type + ' in ' + s.path + ' - ' + s.to);
  lines.push(...retrustNotes(settings).map((note) => 'win-hooks: ' + note));
  for (const f of fixes) lines.push('win-hooks: ' + f);
  if (patched.length || fixes.length) {
    lines.push('win-hooks: repairs are on disk - run /reload-plugins to apply them to this session.');
  }
  const unresolved = issues.length - fixes.length;
  if (unresolved > 0) lines.push('win-hooks: ' + unresolved + ' issue(s) need attention - run /agenv:patch');
  return lines;
}

// One verb, because nobody inspects hooks for their own sake: a healthy host
// leaves nothing to decide and a broken one was always going to be repaired,
// so splitting the two only asks the user which one they needed (CASE-30).
function patchHost(id) {
  const before = inspect(id);
  if (healthy(before)) return report(before) + heartbeat(before);

  try {
    heal(id);
  } catch (e) {
    return report(before) + '\n\n  repair failed - ' + e.message;
  }

  const after = inspect(id);
  return report(before) + '\n\n' + report(after, 'after repair') + heartbeat(after)
    + (healthy(after) ? '\n  repairs are on disk - run /reload-plugins to apply them to this session.' : '\n  some hook issues remain after repair.')
    + retrustNotes(before.settings).map((note) => '\n  ' + note).join('');
}

// Every function below is a declaration, not a const: the dispatch above runs
// before this point in the module, and only declarations are hoisted.

// A repaired user hooks file has a new hash, and Codex skips an untrusted hook
// without a word (CASE-33), so the person is told where to trust it again.
function retrustNotes(settings) {
  return [...new Set(settings.filter((s) => s.retrust).map((s) => s.retrust))]
    .map((file) => file + ' changed, so Codex skips its hooks until you trust them again in /hooks');
}

function statusOf(id) {
  const state = inspect(id);
  return report(state) + heartbeat(state);
}

// A root an open session runs from and cannot find is a broken session, even
// though no hook file is wrong (CASE-36). A restored one is working, and is
// listed so a person can see why a version directory holds only links.
function brokenRoots(roots = []) {
  return roots.filter((r) => r.state !== 'restored');
}

function healthy({ incompatible, issues, settings, roots, skills = [] }) {
  return !incompatible.length && !issues.length && !settings.length && !brokenRoots(roots).length && !skills.length;
}

function rootName(r) {
  return r.plugin + '/' + r.version + ' (' + r.marketplace + ')';
}

function rootDetail(r) {
  if (r.state === 'shadowing') {
    return 'ranks above the installed ' + r.currentVersion + ', so Codex loads it and finds no plugin there';
  }
  if (r.state === 'lapsed') return 'past the grace period with no potential session holders';
  if (r.state === 'outdated') return 'a restored copy of a version no longer installed; ' + r.currentVersion + ' is installed';
  return (r.state === 'missing' ? 'removed' : 'emptied') + ' while a session may still run from it; '
    + r.currentVersion + ' is installed';
}

function report({ host, plugins, incompatible, issues, settings, roots = [], skills = [] }, heading) {
  const title = '# ' + host.label + (heading ? ' ' + heading : '')
    + ' - ' + plugins.length + ' hook file(s) scanned';
  const lines = [title];

  // The label column is measured, not guessed: a fixed width silently ran the
  // longest issue types into the plugin name beside them.
  const rows = [
    ...incompatible.map((i) => ['incompatible', i.id + '  [' + i.event + ']', i.command]),
    ...issues.map((i) => [i.type, i.plugin, i.detail]),
    ...settings.map((s) => [s.type, s.path, s.to]),
    ...brokenRoots(roots).map((r) => [r.state + ' root', rootName(r), rootDetail(r)]),
    // A skill folder an open session listed and cannot read (CASE-37).
    ...skills.map((s) => [s.state + ' skill', s.name, 'listed by open sessions; installed at ' + s.source.replace(/\\/g, '/')]),
  ];
  const info = roots.filter((r) => r.state === 'restored')
    .map((r) => ['restored root', rootName(r), r.original ? 'original bundle for sessions still running from it'
      : 'a copy of ' + r.currentVersion + ' for the sessions still running from it']);
  const width = Math.max(0, ...[...rows, ...info].map(([type]) => type.length));
  const line = ([type, subject, detail]) => '  ' + type.padEnd(width) + '  ' + subject + '  ' + detail;
  lines.push(...rows.map(line));
  if (!rows.length) lines.push('  healthy - every hook is Windows-compatible');
  lines.push(...info.map(line));
  return lines.join('\n');
}

// The happy path is silent, so the run log is the only way to tell a healthy
// host apart from a hook that never dispatched at all (CASE-25).
function heartbeat({ log }) {
  return '\n\n  last runs:\n'
    + (log.length ? log.map((l) => '    ' + l) : ['    (never run)']).join('\n');
}
