// The kind table sets the permitted routes. A fresh paired decision may narrow and reorder them.
// The quota guard decides whether Claude has room; a hot or unavailable route never gets a launch.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classify, workKinds } from './work-kinds.mjs';

const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const THROTTLE_MS = 30 * 60 * 1000;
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

// Aggregate share for callers that display it; unlike daily admission, it has no reset-window information.
export function shareLeft(file) {
  if (!file) return Infinity;
  try {
    const { hist, held = {} } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Object.entries(hist.at(-1).w).filter(([id]) => !held[id]).reduce((sum, [, weekly]) => sum + weekly, 0);
  } catch { return 0; }
}

const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, ''));
const bare = id => String(id).split('/').at(-1);
const family = id => {
  const m = bare(id);
  if (/^claude-(opus|sonnet|fable)-/.test(m)) return m.split('-')[1];
  return m.startsWith('grok-') ? 'xai/' + m : m;
};

function discovered(file) {
  const cfg = read(file), disabled = new Set(cfg.disabledModels ?? []), ids = new Set();
  for (const [provider, row] of Object.entries(cfg.modelDiscovery?.knownModels ?? {})) {
    for (const id of row.ids ?? []) {
      if (disabled.has(provider + '/' + id) || disabled.has(id) || disabled.has(bare(id))) continue;
      ids.add(id); ids.add(provider + '/' + id);
    }
  }
  return ids;
}

function resolve(route, ids) {
  if (route !== 'fable' && route !== 'opus') return ids.has(route) ? route : null;
  const versions = [...ids].map(bare).filter(id => new RegExp('^claude-' + route + '-[0-9-]+$').test(id));
  const newest = versions.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))[0];
  return newest ? (route === 'fable' ? newest : 'opus') : null;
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
export function pick(u, settings, { admission, depleted = false, effortPin = null, throttled = {}, now = Date.now(), hasGptRoute = true } = {}) {
  const { kind, source } = classify(u), row = workKinds.find(r => r.kind === kind);
  let basis = `kind ${kind} (${source})`, model = null, effort = effortPin ?? row?.effort;
  const hold = why => ({ kind, model, effort, basis, held: true, why });
  if (!row) return hold('unknown unit kind: ' + kind);
  for (const [key, label] of [['modelchk', 'modelchk'], ['ladder', 'model-ladder']]) {
    if (!fs.existsSync(settings[key])) throw new Error('model pick: missing ' + label + ' at ' + settings[key]);
  }
  const { routes, basis: decision } = measuredRoutes(settings, row);
  basis += '; ' + decision;
  const named = u.model ? family(u.model) : null;
  // Old opus/sonnet defaults do not pin a row. An explicit model is never silently substituted on a 429.
  const pin = named && (u.modelPinned || !['opus', 'sonnet'].includes(named)) ? named : null;
  if (pin && !row.routes.includes(pin)) return hold('row model ' + u.model + ' conflicts with kind ' + kind);
  if (depleted && !row.easy && !(pin && /^(?:gpt-|xai\/grok-)/.test(pin))) return hold('weekly Claude pool empty: only easy work or an explicit eligible non-Claude assignment continues');
  let ids;
  try { ids = discovered(settings.routes); } catch { return hold('cannot read model discovery at ' + settings.routes); }
  const candidates = pin ? [pin] : [...new Set(routes)];
  if (pin) basis += '; model named on the queue row';
  const tried = [];
  for (let i = 0; i < candidates.length; i++) {
    const route = candidates[i];
    model = resolve(route, ids);
    if (!model) { tried.push(route + ' unavailable'); continue; }
    const claude = route === 'fable' || route === 'opus';
    if (!claude && !hasGptRoute) return hold('no opencodex session route (routes.gpt)');
    if (claude) {
      const budget = admission?.(model);
      if (!budget?.ok) return hold(budget?.why ?? 'no Claude daily allowance reading');
      basis += '; ' + budget.why;
    }
    const hot = [model, route, bare(route)].some(id => Number.isFinite(throttled[id]) && now - throttled[id] < THROTTLE_MS);
    if (hot) {
      tried.push(model + ' ended a session on 429 within 30 min');
      const fallback = family(settings.whenThrottled[model] ?? settings.whenThrottled[bare(route)] ?? '');
      const next = candidates.indexOf(fallback, i + 1);
      if (next > i + 1) candidates.splice(i + 1, 0, ...candidates.splice(next, 1));
      continue;
    }
    // modelchk's effort dial is independent of the kind. Honor a configured ceiling for this model; never let a low pin buy Fable.
    const agents = Object.values(read(settings.omo)['[codex]'].agents);
    const ceilings = agents.filter(a => family(a.model) === route).map(a => efforts.indexOf(a.reasoning)).filter(n => n >= 0);
    const intent = { glance: 'low', measured: 'medium', thorough: 'high', exhaustive: 'max' }[u.modelchkEffort];
    const requested = intent ?? row.effort;
    effort = effortPin ?? (ceilings.length ? efforts[Math.min(efforts.indexOf(requested), Math.max(...ceilings))] : requested);
    if (!efforts.includes(effort)) return hold('invalid effort ' + effort);
    if (route === 'fable' && efforts.indexOf(effort) < efforts.indexOf('high')) effort = 'high';
    if (tried.length) basis += '; skipped ' + tried.join('; ');
    return { kind, model, effort, basis, held: false, why: '' };
  }
  return hold(tried.join('; ') || 'no permitted rung in ' + decision);
}
