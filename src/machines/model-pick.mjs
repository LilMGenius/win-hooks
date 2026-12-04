// Which model and effort a queued unit runs on, decided in one place, in the order the fleet's owner set, highest first:
//   1. The omo settings file (models.omo, ~/.omo/omo.jsonc by default) decides which models and efforts a unit may get. It is read
//      here and never written: only its owner changes it.
//   2. paperthin:modelchk sizes the unit (tier fast, standard or frontier; effort glance, measured, thorough or exhaustive; a domain).
//      modelchk ships rules and no script, so its written rules are applied below, and its SKILL.md must exist or the pick fails.
//      The tier names the omo agents key the unit runs as (models.tiers).
//   3. LilMSkills:model-ladder: its ladder.mjs --due is called on every decision file in models.decisions, and a decision for the task
//      runner-<domain> that is not past its re-judge date replaces the omo rung, only with a model the omo file names.
//   4. On top: a visual unit (visual: true, model fable, or a skill naming uiux, frontend, video, brand or design) runs on the newest
//      Fable in the model routes (models.routes), at high effort or above; heldVisual is the launch preflight that holds it otherwise.
//      Fable goes only to work whose quality needs it, the direction, creative and design work its queue owner marks that way; no
//      unit moves to Fable to use up its quota, since Fable's use counts against the same weekly share (the owner's rule, 2026-12-04).
// The two skills are hard dependencies: a pick fails when either is missing from the skills folder (models.skills).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const VISUAL_SKILL = /uiux|frontend|video|brand|design/i;
const FRONTIER_WORDS = /security|billing|migration|release|architecture|history rewrite|force-push|secret|credential/i;
const CODE_FILE = /\.(m?js|cjs|ts|tsx|jsx|json|ya?ml|css|html|py|ps1|sh)$/i;

// A model whose session ended on a 429 is avoided for this long: a new unit moves to the model models.whenThrottled names for it,
// and a visual unit, which cannot leave Fable, is held. Thirty minutes is about thirty passes of the watch, long enough for an account
// rotation and short enough to come back within the hour.
export const THROTTLE_MS = 30 * 60 * 1000;

const expandHome = (file, home) => (typeof file === 'string' ? file.replace(/^~(?=[\\/]|$)/, home) : file);

// The model settings with their defaults: the omo file and the routes file where those tools keep them, and the skills where the
// skills CLI installs them globally. decisions, whenThrottled and shareFile have no default: without them no ladder decision is read,
// no model is swapped after a 429, and no account share sends a unit elsewhere.
export function modelSettings(models = {}, home = os.homedir()) {
  const skills = expandHome(models.skills ?? '~/.agents/skills', home);
  return {
    omo: expandHome(models.omo ?? '~/.omo/omo.jsonc', home),
    routes: expandHome(models.routes ?? '~/.opencodex/config.json', home),
    ladder: path.join(skills, 'model-ladder', 'scripts', 'ladder.mjs'),
    modelchk: path.join(skills, 'modelchk', 'SKILL.md'),
    decisions: (models.decisions ?? []).map((f) => expandHome(f, home)),
    tiers: { fast: 'lazycodex-worker-low', standard: 'lazycodex-worker-medium', frontier: 'lazycodex-worker-high', ...models.tiers },
    whenThrottled: models.whenThrottled ?? {},
    shareFile: models.shareFile ? expandHome(models.shareFile, home) : null,
    // Points of the Claude weekly share summed over the accounts (the share file's unit); under it a read-only or markdown unit runs
    // on the model whenThrottled names. No default: without it nothing moves before the share is gone.
    claudeReserve: Number.isFinite(models.claudeReserve) ? models.claudeReserve : 0,
  };
}

export const isVisual = (u) => u.visual === true || u.model === 'fable' || (Array.isArray(u.skills) && u.skills.some((s) => VISUAL_SKILL.test(String(s))));
export const heldVisual = (u, model) => isVisual(u) && !/^claude-fable-/.test(model);

function readOmo(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  return JSON.parse(text)['[codex]'].agents;
}

// The Claude share left at the last reading of the account guard: the sum of the weekly shares in the last history row, leaving out
// each account the guard holds out of the proxy rotation (held), since no session reaches its share. A file that is named but cannot
// be read counts as no share, so a unit is never sent to a route whose accounts may be spent.
export function shareLeft(file) {
  if (!file) return Infinity;
  try {
    const { hist, held = {} } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.entries(hist.at(-1).w).filter(([email]) => !held[email]).reduce((sum, [, weekly]) => sum + weekly, 0);
  }
  catch { return 0; }
}

export function newestFable(routesFile) {
  const cfg = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
  const disabled = new Set((cfg.disabledModels ?? []).map(String));
  // A route is a provider's discovered model id that the disabled list does not name (as provider/id).
  const ids = Object.entries(cfg.modelDiscovery?.knownModels ?? {}).flatMap(([provider, known]) => (known.ids ?? []).filter((m) => /^claude-fable-[0-9-]+$/.test(m) && !disabled.has(provider + '/' + m) && !disabled.has(m)));
  const version = (m) => m.slice('claude-fable-'.length).split('-').map(Number);
  ids.sort((a, b) => { const x = version(a), y = version(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0); return 0; });
  if (!ids.length) throw new Error('model pick: no Fable model in the routes at ' + routesFile);
  return ids[0];
}

// paperthin:modelchk's rules, applied to what the queue row says about the unit. A tier or effort written on the row is the person's own
// choice and wins (modelchk: never override an explicit choice).
export function modelchk(u, skillFile) {
  if (!fs.existsSync(skillFile)) throw new Error('model pick: paperthin:modelchk is missing at ' + skillFile);
  const files = (u.files ?? []).map(String);
  const words = [u.title, u.prompt, u.ledgerEntry].filter(Boolean).join(' ');
  const repos = new Set([u.repository, ...(u.repositories ?? [])].filter(Boolean));
  const allMarkdown = files.length > 0 && files.every((f) => /\.md$/i.test(f));
  const domain = files.some((f) => CODE_FILE.test(f)) ? 'coding' : allMarkdown ? 'writing' : files.every((f) => /^out\//.test(f)) ? 'knowledge' : 'general';
  let tier = 'standard', why = 'ordinary repo-grounded work';
  if (FRONTIER_WORDS.test(words) || repos.size > 1) { tier = 'frontier'; why = repos.size > 1 ? 'crosses repositories' : 'names ' + words.match(FRONTIER_WORDS)[0]; }
  else if (allMarkdown && (u.minutes ?? 60) <= 45) { tier = 'fast'; why = 'markdown only, ' + (u.minutes ?? 60) + ' min, reversible'; }
  if (u.tier) { tier = u.tier; why = 'tier set on the queue row'; }
  const effort = u.modelchkEffort ?? { fast: 'glance', standard: 'measured', frontier: 'thorough' }[tier];
  return { tier, effort, domain, why };
}

// model-ladder: a decision for the task runner-<domain>, read only after ladder.mjs --due says it is not past its re-judge date.
export function ladder(domain, allowed, { ladderScript, decisions }) {
  if (!fs.existsSync(ladderScript)) throw new Error('model pick: LilMSkills:model-ladder is missing at ' + ladderScript);
  const task = 'runner-' + domain;
  const seen = [];
  for (const file of decisions.filter((f) => fs.existsSync(f))) {
    const due = spawnSync(process.execPath, [ladderScript, '--due', file], { encoding: 'utf8', windowsHide: true });
    if (due.status === 2) throw new Error('model pick: ladder.mjs --due failed on ' + file + ': ' + due.stderr.trim());
    const tasks = JSON.parse(fs.readFileSync(file, 'utf8')).tasks ?? {};
    seen.push(...Object.keys(tasks));
    const d = tasks[task];
    if (!d) continue;
    if (due.status === 1 && due.stdout.includes(task)) return { pick: null, line: task + ' decision is past its re-judge date (' + d.rejudgeBy + '), omo rung stands' };
    const rung = (d.ladder ?? []).find((m) => allowed.has(m));
    return rung ? { pick: rung, line: task + ' ladder picks ' + rung + ' (' + path.basename(path.dirname(file)) + ')' } : { pick: null, line: task + ' ladder names no model omo.jsonc allows, omo rung stands' };
  }
  return { pick: null, line: 'no ' + task + ' decision (ladder.mjs --due read ' + seen.length + ' tasks: ' + seen.join(', ') + '), omo rung stands' };
}

// The agent CLI takes opus and sonnet as aliases of the newest of each, and every other route id as written.
const cliModel = (id) => { const m = id.replace(/^[a-z]+\//, ''); return /^claude-opus-/.test(m) ? 'opus' : /^claude-sonnet-/.test(m) ? 'sonnet' : m; };

// A modelchk effort names a position on the model's ladder; the omo key's reasoning is the ceiling the unit may reach.
function resolveEffort(effort, omoReasoning) {
  const ceiling = EFFORTS.indexOf(omoReasoning) < 0 ? EFFORTS.length - 1 : EFFORTS.indexOf(omoReasoning);
  const want = { glance: 0, measured: 1, thorough: 2, exhaustive: EFFORTS.length - 1 }[effort];
  return EFFORTS[Math.min(want, ceiling)];
}

// pick(u, settings, { claudeShareLeft, effortPin, throttled, now }) -> { model, effort, held, why, basis }; throttled maps a model
// to the time a session of it ended on a 429, and why says what holds a held unit.
// A model the queue row names is the row owner's choice and wins over the reserve and the share (root 2026-12-05 02:5x, after 64 opus
// units were sent to a GPT account that answered 429): a row naming a model outside Claude (gpt-*, grok-*) gets it, and a row naming
// opus or sonnet gets it only with modelPinned, since about 1,300 rows carry "opus" as the queue's old default and pinning them all
// would undo the reserve. A row model that ended a session on a 429 within 30 min holds the unit, never moves it. A fallback that is hot
// passes the unit on to the model whenThrottled names for the fallback, when that one is not hot (the grok rung behind a locked GPT
// account).
export function pick(u, settings, { claudeShareLeft = Infinity, effortPin = null, throttled = {}, now = Date.now() } = {}) {
  const agents = readOmo(settings.omo);
  const allowed = new Set(Object.values(agents).map((a) => a.model));
  const chk = modelchk(u, settings.modelchk);
  const key = settings.tiers[chk.tier];
  const omoRow = agents[key];
  if (!omoRow) throw new Error('model pick: ' + settings.omo + ' names no agent ' + key + ' for the ' + chk.tier + ' tier');
  const lad = ladder(chk.domain, allowed, { ladderScript: settings.ladder, decisions: settings.decisions });
  let model = cliModel(lad.pick ?? omoRow.model);
  let effort = resolveEffort(chk.effort, omoRow.reasoning);
  let extra = '';
  const hot = (m) => now - (throttled[m] ?? 0) < THROTTLE_MS;
  let held = false;
  let why = '';
  const rowModel = u.model && !isVisual(u) ? cliModel(String(u.model)) : null;
  const pinned = Boolean(rowModel) && (u.modelPinned === true || (!/^(opus|sonnet)$/.test(rowModel) && rowModel !== model));
  if (pinned) model = rowModel;
  // The fallback of a fallback stands in when the first fallback is hot, so a locked account does not stop the reserve's move.
  const first = settings.whenThrottled[model];
  const second = first && hot(first) ? settings.whenThrottled[first] : null;
  const elsewhere = second && !hot(second) ? second : first;
  // A fallback that ended a session on a 429 within 30 min takes no unit (2026-12-04 11:1x: coggs-module-audit-1204 and both
  // relaunches went to the reserve's model while its one account cooled down, and each ended on a 429 within seconds).
  const fallbackHot = Boolean(elsewhere) && hot(elsewhere);
  if (isVisual(u)) {
    model = newestFable(settings.routes);
    if (EFFORTS.indexOf(effort) < EFFORTS.indexOf('high')) effort = 'high';
    extra = '; visual unit, forced to ' + model + ' (newest Fable in ' + settings.routes.replaceAll('\\', '/') + ')';
    if (hot(model)) { held = true; why = model + ' ended a session on 429 within 30 min'; extra += '; ' + why + ', held'; }
  } else if (pinned) {
    extra = '; ' + model + ' named on the queue row' + (u.modelPinned === true ? ' (modelPinned)' : '') + ', kept over the reserve and the share';
    if (hot(model)) { held = true; why = model + ' named on the queue row ended a session on 429 within 30 min'; extra += '; ' + why + ', held'; }
  } else if (claudeShareLeft <= 0 && elsewhere) {
    if (fallbackHot) { held = true; why = 'no Claude share left and ' + elsewhere + ' ended a session on 429 within 30 min'; extra = '; ' + why + ', held'; }
    else { extra = '; no Claude share left at the account guard, ' + model + ' runs as ' + elsewhere; model = elsewhere; }
  } else if (claudeShareLeft < settings.claudeReserve && elsewhere && (chk.domain === 'knowledge' || chk.domain === 'writing')) {
    if (fallbackHot) {
      held = hot(model);
      why = model + ' and ' + elsewhere + ' each ended a session on 429 within 30 min';
      extra = '; Claude share ' + claudeShareLeft + ' under the reserve ' + settings.claudeReserve + ', but ' + elsewhere + ' ended a session on 429 within 30 min, so the ' + chk.domain + ' unit stays on ' + model + (held ? ', which did too, held' : '');
    } else { extra = '; Claude share ' + claudeShareLeft + ' under the reserve ' + settings.claudeReserve + ', a ' + chk.domain + ' unit runs as ' + elsewhere; model = elsewhere; }
  } else if (hot(model) && elsewhere) {
    if (fallbackHot) { held = true; why = model + ' and ' + elsewhere + ' each ended a session on 429 within 30 min'; extra = '; ' + why + ', held'; }
    else { extra = '; ' + model + ' ended a session on 429 within 30 min, runs as ' + elsewhere; model = elsewhere; }
  }
  if (effortPin) effort = effortPin;
  const basis = 'omo.jsonc [codex].agents.' + key + ' = ' + omoRow.model + ' ' + omoRow.reasoning + '; model-ladder: ' + lad.line + '; modelchk: ' + chk.tier + ' + ' + chk.effort + ', ' + chk.domain + ' (' + chk.why + ')' + extra + (effortPin ? '; effort pinned ' + effortPin : '');
  if (!held && heldVisual(u, model)) { held = true; why = 'a visual unit would start on ' + model + ', not Fable'; }
  return { model, effort, held, why, basis };
}
