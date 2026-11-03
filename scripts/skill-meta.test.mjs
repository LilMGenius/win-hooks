// Every skill under skills/ carries agents/openai.yaml with the three values hosts list it by:
// a title, a 25 to 64 character blurb and a default prompt naming $<skill>. The file is read in one
// shape every YAML parser reads alike (a top-level key line, then two-space keys with a double-quoted
// value or true/false), since this repository has no YAML dependency.
// Measured 2026-11-02: init, load and save had no openai.yaml and nothing here checked it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKILLS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'skills');

export function openaiYamlProblems(src, name) {
  if (src == null) return ['agents/openai.yaml missing'];
  const values = {};
  let section = '';
  for (const line of src.replace(/\r\n/g, '\n').split('\n')) {
    if (!line.trim()) continue;
    const top = line.match(/^([a-z_]+):$/);
    if (top) { section = top[1]; continue; }
    const kv = line.match(/^  ([a-z_]+): (?:"([^"\\]*)"|(true|false))$/);
    if (!kv || !section) return ['line outside the readable shape: ' + line.slice(0, 40)];
    values[section + '.' + kv[1]] = kv[2] ?? kv[3];
  }
  const out = [];
  if (!values['interface.display_name']) out.push('no display_name');
  const blurb = values['interface.short_description'] || '';
  if (blurb.length < 25 || blurb.length > 64) out.push('short_description is ' + blurb.length + ' characters, not 25 to 64');
  if (!(values['interface.default_prompt'] || '').includes('$' + name)) out.push('default_prompt does not name $' + name);
  return out;
}

test('every skill has a readable openai.yaml naming itself', () => {
  const skills = readdirSync(SKILLS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  assert.ok(skills.length > 0);
  for (const name of skills) {
    const file = path.join(SKILLS, name, 'agents', 'openai.yaml');
    assert.deepEqual(openaiYamlProblems(existsSync(file) ? readFileSync(file, 'utf8') : null, name), [], name);
  }
});

test('the check fails a missing file, a short blurb, a prompt naming another skill and an unquoted value', () => {
  const good = 'interface:\n  display_name: "X"\n  short_description: "twenty five characters long!"\n  default_prompt: "Use $x now."\n';
  assert.deepEqual(openaiYamlProblems(good, 'x'), []);
  assert.equal(openaiYamlProblems(null, 'x').length, 1);
  assert.ok(openaiYamlProblems(good.replace('twenty five characters long!', 'short'), 'x').length);
  assert.ok(openaiYamlProblems(good, 'y').length);
  assert.ok(openaiYamlProblems('interface:\n  display_name: X: y\n', 'x').length);
});
