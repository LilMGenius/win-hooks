import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problems, progress, render, renderSummary } from './support-table.mjs';

const manifest = { profileLayout: { files: [{ repo: 'configs/a.json' }], dirs: [], keys: ['vscodeExtensions', 'git'] }, tasks: { omoShims: {} } };
const reg = (programs) => ({ levels: ['full', 'partial', 'detect', 'planned'], categories: ['IDE'], programs });

test('a capture the manifest does not declare fails', () => {
  const out = problems(reg([{ name: 'X', category: 'IDE', level: 'full', what: '', captures: ['files:configs/missing.json'] }]), manifest);
  assert.equal(out.length, 1);
});

test('full support that names nothing fails, planned support that names something fails', () => {
  assert.equal(problems(reg([{ name: 'X', category: 'IDE', level: 'full', what: '', captures: [] }]), manifest).length, 1);
  assert.equal(problems(reg([{ name: 'Y', category: 'IDE', level: 'planned', what: '', captures: ['key:git'] }]), manifest).length, 1);
});

test('declared files, lists and keys pass', () => {
  const out = problems(reg([{ name: 'X', category: 'IDE', level: 'full', what: '', captures: ['files:configs/a.json', 'list:vscodeExtensions', 'key:git', 'key:tasks.omoShims'] }]), manifest);
  assert.deepEqual(out, []);
});

test('a category split across the list or placed out of order fails', () => {
  const two = { levels: ['full', 'partial', 'detect', 'planned'], categories: ['IDE', 'Editor'], programs: [] };
  const row = (name, category) => ({ name, category, level: 'planned', what: '', captures: [] });
  assert.deepEqual(problems({ ...two, programs: [row('A', 'IDE'), row('B', 'Editor')] }, manifest), []);
  assert.equal(problems({ ...two, programs: [row('B', 'Editor'), row('A', 'IDE')] }, manifest).length, 1);
  assert.equal(problems({ ...two, programs: [row('A', 'IDE'), row('B', 'Editor'), row('C', 'IDE')] }, manifest).length, 1);
});

test('the table replaces only the marked block, one section per category', () => {
  const readme = 'a\n<!-- support-table:start -->\nold\n<!-- support-table:end -->\nb\n';
  const out = render(readme, reg([{ name: 'X', category: 'IDE', level: 'detect', what: 'w', captures: [] }]));
  assert.match(out, /^a\n<!-- support-table:start -->\n\n### IDE\n\n\| Program \| Support/);
  assert.match(out, /\| X \| 👀 Detected \| w \|\n\n<!-- support-table:end -->\nb\n$/);
  assert.doesNotMatch(out, /old/);
});

test('rows keep the registry order inside a section', () => {
  const out = render('<!-- support-table:start -->\n<!-- support-table:end -->\n', reg([
    { name: 'Zed', category: 'IDE', level: 'planned', what: 'z', captures: [] },
    { name: 'Atom', category: 'IDE', level: 'detect', what: 'a', captures: [] },
  ]));
  assert.ok(out.indexOf('| Zed |') < out.indexOf('| Atom |'));
});

test('progress counts each level and the full share among installed programs', () => {
  const out = progress(reg([
    { name: 'A', category: 'IDE', level: 'full', what: '', captures: [] },
    { name: 'B', category: 'IDE', level: 'detect', what: '', captures: [] },
    { name: 'C', category: 'IDE', level: 'planned', what: '', captures: [] },
  ]));
  assert.match(out, /\| 1 \| 0 \| 1 \| 1 \| 1 of 2 \(50%\) \|$/);
});

test('the README summary counts each level per category, links the matrix section and leaves a zero blank', () => {
  const two = { levels: ['full', 'partial', 'detect', 'planned'], categories: ['IDE', 'Shell and prompt'], programs: [
    { name: 'A', category: 'IDE', level: 'full', what: '', captures: [] },
    { name: 'B', category: 'IDE', level: 'full', what: '', captures: [] },
    { name: 'C', category: 'Shell and prompt', level: 'planned', what: '', captures: [] },
  ] };
  const out = renderSummary('a\n<!-- support-summary:start -->\nold\n<!-- support-summary:end -->\nb\n', two);
  assert.match(out, /\| \[IDE\]\(docs\/SUPPORT-MATRIX\.md#ide\) \| 2 \|  \|  \|  \|/);
  assert.match(out, /\| \[Shell and prompt\]\(docs\/SUPPORT-MATRIX\.md#shell-and-prompt\) \|  \|  \|  \| 1 \|/);
  assert.doesNotMatch(out, /old/);
});
