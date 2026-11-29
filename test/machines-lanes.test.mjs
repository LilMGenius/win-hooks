import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { main } from '../bin/agenv.mjs';
import { SAMPLE_MARKER, laneWords, measureLanes, parseSamples, summarizeRound } from '../src/machines/lanes.mjs';

// The lane measurement: how many jobs a machine carries at once, read from the machine's own memory and processor while that many
// jobs run. The reduction and the orchestration are checked with invented numbers; one real round runs on this machine.
const windowsOnly = { skip: process.platform !== 'win32' && 'the machine is sampled with Windows CIM classes' };
const sample = (commitMB, cpu, availMB = 40000) => ({ at: '2026-11-30T00:00:00.000Z', availMB, commitMB, cpu });

test('sample lines are read from output that carries other text, and a broken line is dropped', () => {
  const text = 'noise\n' + SAMPLE_MARKER + JSON.stringify(sample(20000, 5)) + '\n' + SAMPLE_MARKER + '{"at":\n' + SAMPLE_MARKER + JSON.stringify(sample(21000, 9)) + '\n';
  assert.deepEqual(parseSamples(text).map((s) => s.commitMB), [20000, 21000]);
});

test('a round is reduced to how long each job took, how much memory it added to the machine and how high the processor went', () => {
  const round = summarizeRound({ jobs: 3, results: [{ exit: 0, seconds: 40.5 }, { exit: 0, seconds: 40.2 }, { exit: 0, seconds: 40.2 }], baselineCommitMB: 20000, samples: [sample(20100, 10, 30000), sample(22048, 64, 18000), sample(21000, 5, 25000)] });
  assert.deepEqual(round, { jobs: 3, passed: true, run_s: [40.5, 40.2, 40.2], commit_gb_added: 2, cpu_peak_pct: 64, avail_gb_min: 17.6, samples: 3 });
  assert.equal(summarizeRound({ jobs: 1, results: [{ exit: 1, seconds: 3 }], baselineCommitMB: 1, samples: [] }).passed, false);
  assert.equal(summarizeRound({ jobs: 1, results: [{ exit: 0, seconds: 3 }], baselineCommitMB: 1, samples: [] }).cpu_peak_pct, null);
});

test('the orchestration runs each count of jobs at once, samples around them and suggests the largest count where every job passed', async () => {
  const log = [];
  const timeline = { 1: 10, 3: 11, 6: 14 };
  const out = await measureLanes({
    counts: [1, 3, 6], settleMs: 0,
    runJob: async (jobs, i) => { log.push('job ' + jobs + '/' + i); return { exit: jobs === 6 && i === 5 ? 1 : 0, seconds: timeline[jobs] }; },
    startSampler: async (jobs) => {
      log.push('sampler ' + jobs + ' start');
      return { baseline: async () => 20000, stop: () => { log.push('sampler ' + jobs + ' stop'); return [sample(20000 + jobs * 1024, jobs * 10)]; } };
    },
  });
  assert.deepEqual(Object.keys(out.measured), ['c1', 'c3', 'c6']);
  assert.equal(out.measured.c3.commit_gb_added, 3);
  assert.equal(out.measured.c6.passed, false);
  assert.equal(out.lanes, 3, 'six had a failing job, so three is the largest count measured green');
  assert.match(out.basis, /largest count measured with every job passing/);
  assert.deepEqual(log.slice(0, 3), ['sampler 1 start', 'job 1/0', 'sampler 1 stop']);
  assert.equal(log.filter((l) => l.startsWith('job 3/')).length, 3);
  assert.deepEqual(laneWords(out).slice(0, 2), ['1 job at once: 10 s, 1 GB more memory in use, processor peak 10%.', '3 jobs at once: 11 s each (+10% against one), 3 GB more memory in use, processor peak 30%.']);
});

test('measuring through the command runs real jobs in real lanes on this machine and writes the result where it was told', windowsOnly, async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-lanes-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const repo = path.join(base, 'project');
  mkdirSync(repo);
  const [git] = await whichAll('git');
  for (const args of [['init', '--quiet'], ['config', 'user.name', 'tester'], ['config', 'user.email', 'tester@example.invalid'], ['config', 'commit.gpgsign', 'false']]) assert.equal((await run({ executable: git, args, cwd: repo })).exit, 0);
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  for (const args of [['add', '-A'], ['commit', '--quiet', '-m', 'fixture']]) assert.equal((await run({ executable: git, args, cwd: repo })).exit, 0);
  const outFile = path.join(base, 'lanes.json');
  const out = await main(['machine', 'lanes', '--host', 'local', '--runner-root', path.join(base, 'runner'), '--counts', '1,2', '--no-install', '--out', outFile, '--json', repo, '--', 'node', '-e', 'setTimeout(() => {}, 1200)'], { ...process.env, AGENV_STATE_ROOT: path.join(base, 'state') });
  assert.equal(out.exitCode, 0, out.text);
  const result = JSON.parse(out.text);
  assert.deepEqual([result.measured.c1.run_s.length, result.measured.c2.run_s.length, result.lanes], [1, 2, 2]);
  assert.ok(result.measured.c2.run_s.every((s) => s >= 1) && result.measured.c1.cpu_peak_pct >= 0);
  assert.deepEqual(JSON.parse((await import('node:fs')).readFileSync(outFile, 'utf8')).lanes, 2);
});
