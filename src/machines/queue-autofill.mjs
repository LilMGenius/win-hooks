import fs from 'node:fs';
import path from 'node:path';
import { run } from '../runtime.mjs';
import { classify, workKinds } from './work-kinds.mjs';

export async function requestCandidates(command, home, request) {
  const [program, ...args] = command.map((arg) => arg.replace(/^~(?=[\\/])/, home));
  const result = await run({ executable: program === 'node' ? process.execPath : program, args, input: JSON.stringify(request) });
  if (result.exit !== 0) throw Error(result.stderr.text.trim() || 'selector ' + (result.timedOut ? 'timed out' : 'exited ' + (result.exit ?? result.error)));
  const { candidates } = JSON.parse(result.stdout.text);
  if (!Array.isArray(candidates)) throw Error('selector must return a candidates array');
  return candidates;
}

function modelFor(title, files) {
  const { kind } = classify({ title, files });
  const work = workKinds.find((row) => row.kind === kind);
  const route = work.routes[0];
  if (route === 'fable' || route === 'opus') return { kind, model: route, effort: work.effort, modelPinned: true, visual: route === 'fable' };
  const clerical = route === 'xai/grok-4.7';
  return { kind, model: clerical ? route : 'gpt-6.2-sol', effort: clerical ? 'xhigh' : 'high', modelPinned: true, visual: false };
}

const validFile = (file) => typeof file === 'string' && file && !path.isAbsolute(file) && !/[:\\]/.test(file) && !file.split('/').includes('..');

export function appendCandidates({ candidates, fleet, queueFile, limit, ledgerKey, hasCheckout, getState }) {
  // The selector ran against an earlier snapshot. Read the current queue before a single atomic append.
  const raw = fs.readFileSync(queueFile, 'utf8');
  const queue = JSON.parse(raw);
  const state = getState();
  const ids = new Set(queue.units.map((u) => u.id));
  const names = new Set(queue.units.map((u) => u.name));
  const occupied = new Set(queue.units.filter((u) => !state.launched[u.id]?.ended || state.hold?.includes(u.id) || state.skip?.includes(u.id)).map(ledgerKey));
  const added = [];
  for (const candidate of candidates) {
    if (added.length >= limit) break;
    const { id, name, repository, ledgerEntry, files, title, promptText } = candidate ?? {};
    if (typeof id !== 'string' || !/^[\w.-]+$/.test(id) || ids.has(id) || typeof name !== 'string' || !/^[a-z][a-z\d-]*$/.test(name) || names.has(name)
      || typeof repository !== 'string' || !hasCheckout(repository) || typeof ledgerEntry !== 'string' || !ledgerEntry.trim() || occupied.has(ledgerEntry)
      || typeof title !== 'string' || !Array.isArray(files) || !files.length || !files.every(validFile) || typeof promptText !== 'string' || !promptText.trim()) continue;
    const source = path.join(fleet.promptsDir, 'autofill', name + '.md');
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, promptText);
    const prompt = path.relative(fleet.inputsRoot, source).replaceAll('\\', '/');
    added.push({
      id, name, repository, ledgerEntry, title, files, prompt,
      base: repository + '@origin/main', machineClass: 'any runner', startNow: 'autofill',
      needs: ['checkout', 'models'], inputs: [], done: 'fleet/' + name + ' and out/REPORT.md',
      ...modelFor(title, files),
    });
    ids.add(id);
    names.add(name);
    occupied.add(ledgerEntry);
  }
  if (!added.length) return added;
  queue.units.push(...added);
  const indent = /^\{\r?\n([ \t]+)/.exec(raw)?.[1] ?? '';
  const tmp = queueFile + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(queue, null, indent) + '\n');
  fs.renameSync(tmp, queueFile);
  return added;
}
