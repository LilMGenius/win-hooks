// The kind table sets the permitted routes. A fresh paired decision may narrow and reorder them.
// The quota guard decides whether Claude has room; a hot or unavailable route never gets a launch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, workKinds } from './work-kinds.mjs';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const THROTTLE_MS = 30 * 60 * 1000;
// One watcher pass is about two to five minutes, so a model opencodex drops is seen by the next pass after this.
export const LIST_TTL_MS = 5 * 60 * 1000;
export function modelSettings(models = {}, home = os.homedir()) {
  const expand = f => f.replace(/^~(?=[\\/]|$)/, home);
  const skills = expand(models.skills ?? '~/.agents/skills');
  return {
    omo: expand(models.omo ?? '~/.omo/omo.jsonc'),
    routes: expand(models.routes ?? '~/.opencodex/config.json'),
    ladder: path.join(skills, 'model-ladder', 'scripts', 'ladder.mjs'),
    modelchk: path.join(skills, 'modelchk', 'SKILL.md'),
    decisions: (models.decisions ?? []).map(expand),
    whenThrottled: models.whenThrottled ?? {},
    shareFile: models.shareFile ? expand(models.shareFile) : null,
    claudeLaunchPoints: models.claudeLaunchPoints,
  };
}

// Machine placement, not permission to spend Fable: a frontend fix can need a visual runner but not a creative model.
export const isVisual = u => u.visual === true || u.model === 'fable' || u.skills?.some(s => /uiux|frontend|video|brand|design/i.test(s)) || workKinds.find(r => r.kind === classify(u).kind)?.routes.includes('fable');

// Aggregate share for readers of the guard's history; daily admission uses reset-window data instead.
export function shareLeft(file) {
  if (!file) return Infinity;
  try {
    const { hist, held = {} } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.entries(hist.at(-1).w).filter(([id]) => !held[id]).reduce((sum, [, weekly]) => sum + weekly, 0);
  } catch { return 0; }
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const bare = id => String(id).split('/').at(-1);
const isClaude = route => ['opus', 'sonnet', 'fable'].includes(route);
const isRelay = route => /^(?:gpt-|xai\/grok-)/.test(route);
const family = id => {
  const m = bare(id);
  if (/^claude-(opus|sonnet|fable)-/.test(m)) return m.split('-')[1];
  return m.startsWith('grok-') ? 'xai/' + m : m;
};

function discovered(file) {
  const cfg = read(file), disabled = new Set(cfg.disabledModels ?? []), ids = new Set();
  for (const [provider, row] of Object.entries(cfg.modelDiscovery?.knownModels ?? {})) {
    for (const id of row.ids ?? []) {
      const model = bare(id);
      if (disabled.has(provider + '/' + model) || disabled.has(id) || disabled.has(model) || (model.startsWith('grok-') && disabled.has(family(model)))) continue;
      ids.add(model);
      if (model.startsWith('grok-')) ids.add(family(model));
    }
  }
  return { ids, disabled };
}

// The models opencodex serves now, from its /v1/models, or null when that list cannot be read. Its config's discovery rows are not
// that list: on 2026-12-05 the openai row had held no id since 12-02 while /v1/models offered gpt-6.2-sol, and every GPT unit waited.
let served = { base: null, at: 0, ids: null };
export function liveModels(base, now = Date.now()) {
  if (!base) return null;
  if (served.base === base && now - served.at < LIST_TTL_MS) return served.ids;
  const url = String(base).replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1/models';
  const get = "fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))).then((j) => process.stdout.write(JSON.stringify((j.data ?? []).map((m) => m.id))), (e) => { process.stderr.write(String(e?.message ?? e)); process.exit(1); })";
  const r = spawnSync(process.execPath, ['-e', get, url], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
  let ids = null;
  try { const list = r.status === 0 ? JSON.parse(r.stdout) : null; if (Array.isArray(list)) ids = list.map(String); } catch {}
  served = { base, at: now, ids };
  return ids;
}

function resolve(route, ids) {
  if (!isClaude(route)) return ids.has(route) ? route : null;
  const versions = [...ids].filter(id => new RegExp('^claude-' + route + '-[0-9-]+$').test(id));
  if (route !== 'fable') return versions.length || ids.has(route) ? route : null;
  return versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0] ?? null;
}

function measuredRoutes(settings, row) {
  const task = 'runner-' + row.kind;
  for (const file of settings.decisions.filter(fs.existsSync)) {
    const decision = read(file).tasks?.[task];
    if (!decision) continue;
    const due = spawnSync(process.execPath, [settings.ladder, '--due', file], { encoding: 'utf8', windowsHide: true });
    if (due.status !== 0 && due.status !== 1) throw new Error('model-ladder --due failed: ' + (due.error?.message ?? due.stderr));
    if (due.status === 1 && due.stdout.split(/[:,\s]+/).includes(task)) continue;
    return { routes: (decision.ladder ?? []).map(family).filter(r => row.routes.includes(r)), basis: 'paired ' + task };
  }
  return { routes: row.routes, basis: 'work table (no current paired result)' };
}

// Receive a read-only pacing quote here. The dispatcher makes an atomic reservation just before a real start.
// listModels returns the models opencodex serves, or null when it cannot say; a caller that passes none keeps the discovery rows alone.
export function pick(u, settings, { admission, depleted = false, effortPin = null, throttled = {}, now = Date.now(), hasGptRoute = true, listModels } = {}) {
  const { kind, source } = classify(u), row = workKinds.find(r => r.kind === kind);
  let basis = `kind ${kind} (${source})`, model = null, effort = effortPin ?? row?.effort;
  const hold = why => ({ kind, model, effort, basis, held: true, why });
  if (!row) return hold('unknown unit kind: ' + kind);
  for (const [key, label] of [['modelchk', 'modelchk'], ['ladder', 'model-ladder']]) {
    if (!fs.existsSync(settings[key])) throw new Error('model pick: missing ' + label + ' at ' + settings[key]);
  }
  const named = u.model ? family(u.model) : null;
  // Old opus/sonnet defaults are not pins. Inference cannot override a legacy row's explicit assignment,
  // but a Claude-only quality floor or an explicitly named kind still sets the permitted routes.
  const pin = named && (u.modelPinned === true || !['opus', 'sonnet'].includes(named)) ? named : null;
  const legacyPin = pin && source !== 'explicit' && (row.routes.includes(pin) || ['opus', 'sonnet'].includes(pin));
  if (pin && !row.routes.includes(pin) && !legacyPin) return hold('row model ' + u.model + ' conflicts with kind ' + kind);
  if (depleted && !row.easy && !isRelay(pin)) return hold('weekly Claude pool empty: only easy work or an explicit eligible non-Claude assignment continues');
  const { routes, basis: decision } = pin ? { routes: [pin], basis: 'model named on the queue row' } : measuredRoutes(settings, row);
  basis += '; ' + decision;
  let found = null;
  try { found = discovered(settings.routes); } catch {}
  const live = listModels ? listModels() : undefined;
  if (!found && !live) {
    if (live === undefined) return hold('cannot read model discovery at ' + settings.routes);
    found = { ids: new Set(), disabled: new Set() };
  }
  const ids = found ? found.ids : new Set();
  for (const id of live ?? []) {
    const model = bare(id);
    if (found?.disabled.has(id) || found?.disabled.has(model) || (model.startsWith('grok-') && found?.disabled.has(family(model)))) continue;
    ids.add(model);
    if (model.startsWith('grok-')) ids.add(family(model));
  }
  // When opencodex cannot say what it serves, a GPT or Grok route runs as the row or kind names it and the pass says so once,
  // since a missing list is no evidence the model is gone and holding every unit on it starved the queue.
  const unread = live === null;
  let alert = '';
  const candidates = [...new Set(routes)];
  const tried = [];
  for (let i = 0; i < candidates.length; i++) {
    const route = candidates[i];
    model = resolve(route, ids);
    if (!model && unread && !isClaude(route) && !found?.disabled.has(route) && !found?.disabled.has(bare(route))) {
      model = route;
      alert = 'opencodex model list unreadable; ' + route + ' runs as named';
    }
    if (!model) { tried.push(route + ' unavailable'); continue; }
    const hot = [model, route, bare(route), family(route)].some(id => Number.isFinite(throttled[id]) && now - throttled[id] < THROTTLE_MS);
    if (hot) {
      tried.push(model + ' ended a session on 429 within 30 min');
      const fallback = family(settings.whenThrottled[model] ?? settings.whenThrottled[route] ?? settings.whenThrottled[bare(route)] ?? '');
      const next = candidates.indexOf(fallback, i + 1);
      if (next > i + 1) candidates.splice(i + 1, 0, ...candidates.splice(next, 1));
      continue;
    }
    if (isClaude(route)) {
      const budget = admission?.(model);
      if (!budget?.ok) return hold(budget?.why ?? 'no Claude daily allowance reading');
      basis += '; ' + budget.why;
    } else if (!hasGptRoute) return hold('no opencodex session route (routes.gpt)');
    // modelchk's effort dial is independent of the kind. Honor a configured ceiling for this model; never let a low pin buy Fable.
    const agents = Object.values(read(settings.omo)['[codex]'].agents);
    const ceilings = agents.filter(a => family(a.model) === route).map(a => efforts.indexOf(a.reasoning)).filter(n => n >= 0);
    const intent = { glance: 'low', measured: 'medium', thorough: 'high', exhaustive: 'max' }[u.modelchkEffort];
    const requested = intent ?? row.effort;
    effort = effortPin ?? (ceilings.length ? efforts[Math.min(efforts.indexOf(requested), Math.max(...ceilings))] : requested);
    if (!efforts.includes(effort)) return hold('invalid effort ' + effort);
    if (route === 'fable' && efforts.indexOf(effort) < efforts.indexOf('high')) effort = 'high';
    // grok-4.7 never runs below high, and runs at xhigh unless the route's ceiling or an explicit pin is only high (founder 2026-12-05 07:42).
    if (route === 'xai/grok-4.7' || bare(route) === 'grok-4.7') {
      const cap = ceilings.length ? Math.max(...ceilings) : efforts.indexOf('xhigh');
      const want = effortPin ? efforts.indexOf(effortPin) : efforts.indexOf('xhigh');
      effort = efforts[Math.max(efforts.indexOf('high'), Math.min(want, cap))];
    }
    if (tried.length) basis += '; skipped ' + tried.join('; ');
    if (alert) basis += '; ' + alert;
    return { kind, model, effort, basis, held: false, why: '', alert };
  }
  return hold(tried.join('; ') || 'no permitted rung in ' + decision);
}
